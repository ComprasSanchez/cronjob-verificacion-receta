import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Pool, PoolConfig } from 'pg';
import { CAFAPRO_DEFAULTS, CAFAPRO_OBRAS_SOCIALES } from './cafapro.constants';

@Injectable()
export class CafaproService implements OnModuleDestroy {
    private readonly logger = new Logger(CafaproService.name);
    private cafaproPool: Pool | null = null;

    constructor(
        private readonly configService: ConfigService,
        @InjectDataSource('postgresConnection')
        private readonly auditoriaDataSource: DataSource,
    ) {}

    private getCafaproPool(): Pool {
        if (!this.cafaproPool) {
            const poolConfig: PoolConfig = {
                host:
                    this.configService.get<string>('CAFAPRO_DB_HOST') ||
                    'turntable.proxy.rlwy.net',
                port: Number(this.configService.get<number>('CAFAPRO_DB_PORT')) || 58733,
                user: this.configService.get<string>('CAFAPRO_DB_USER') || 'postgres',
                password:
                    this.configService.get<string>('CAFAPRO_DB_PASSWORD') ||
                    'GRUMDrCHxkMKASBLdeExKxOntdCIhksa',
                database:
                    this.configService.get<string>('CAFAPRO_DB_DATABASE') || 'railway',
                ssl:
                    this.configService.get<string>('CAFAPRO_DB_SSL', 'true') === 'true'
                        ? { rejectUnauthorized: false }
                        : false,
                max: 5,
                idleTimeoutMillis: 30000,
                connectionTimeoutMillis: 10000,
            };
            this.cafaproPool = new Pool(poolConfig);
            this.cafaproPool.on('error', (err) => {
                this.logger.error('Error inesperado en el pool de Cafapro', err);
            });
        }
        return this.cafaproPool;
    }

    async onModuleDestroy() {
        if (this.cafaproPool) {
            await this.cafaproPool.end();
            this.cafaproPool = null;
        }
    }

    @Cron('30 5 * * *')
    async reconciliacionDiariaCafapro() {
        this.logger.log('⏰ Iniciando reconciliación programada diaria con Cafapro (05:30)...');
        await this.sincronizarConCafapro(CAFAPRO_DEFAULTS.DIAS_RECONCILIACION);
    }

    /**
     * Sincroniza recetas de obras sociales Cafapro que no tengan estado=true
     * contra las recepciones físicas confirmadas en Cafapro.
     */
    async sincronizarConCafapro(diasAtras: number = CAFAPRO_DEFAULTS.DIAS_RECONCILIACION) {
        const inicioTime = Date.now();
        this.logger.log(
            `🚀 Iniciando sincronización Cafapro -> receta-auditado para los últimos ${diasAtras} días...`,
        );

        try {
            // 1. Obtener recetas pendientes de Cafapro en auditoría
            const candidatas = await this.auditoriaDataSource.query(
                `
                SELECT id, TRIM(codigo_autorizacion) as codigo_autorizacion
                FROM "receta-auditado"
                WHERE fecha_dispensacion >= NOW() - make_interval(days => $1)
                  AND sucursal != 31
                  AND comprobante NOT LIKE 'NC%'
                  AND (estado IS NULL OR estado = false)
                  AND id_ob_soc_plex = ANY($2::int[])
                  AND codigo_autorizacion IS NOT NULL
                  AND TRIM(codigo_autorizacion) != '';
                `,
                [diasAtras, [...CAFAPRO_OBRAS_SOCIALES]],
            );

            if (!candidatas || candidatas.length === 0) {
                this.logger.log(
                    '✅ No hay recetas pendientes de Cafapro para conciliar en este período.',
                );
                return { totalCandidatas: 0, actualizadas: 0 };
            }

            this.logger.log(
                `📋 Recetas candidatas pendientes en auditoría: ${candidatas.length}`,
            );

            // Mapeo codigo_autorizacion -> Array<id>
            const codToIds = new Map<string, number[]>();
            for (const r of candidatas) {
                const cod = r.codigo_autorizacion;
                const arr = codToIds.get(cod);
                if (arr) {
                    arr.push(r.id);
                } else {
                    codToIds.set(cod, [r.id]);
                }
            }

            const codigos = Array.from(codToIds.keys());
            this.logger.log(`🔍 Códigos únicos a consultar en Cafapro: ${codigos.length}`);

            // 2. Consultar en Cafapro cuáles fueron recepcionadas físicamente
            const pool = this.getCafaproPool();
            const idsParaActualizar: number[] = [];
            const chunkSizeCafapro = CAFAPRO_DEFAULTS.CHUNK_CONSULTA_CAFAPRO;

            for (let i = 0; i < codigos.length; i += chunkSizeCafapro) {
                const chunk = codigos.slice(i, i + chunkSizeCafapro);
                const res = await pool.query(
                    `
                    SELECT DISTINCT nro_referencia
                    FROM archivo
                    WHERE nro_referencia = ANY($1::varchar[])
                      AND recepcion_id IS NOT NULL;
                    `,
                    [chunk],
                );

                for (const row of res.rows) {
                    const ids = codToIds.get(row.nro_referencia);
                    if (ids) {
                        for (const id of ids) {
                            idsParaActualizar.push(id);
                        }
                    }
                }
            }

            this.logger.log(
                `🎯 Recetas confirmadas en Cafapro listas para marcar estado=true: ${idsParaActualizar.length}`,
            );

            if (idsParaActualizar.length === 0) {
                this.logger.log('ℹ️ Ninguna de las recetas pendientes figura aún como recibida en Cafapro.');
                return { totalCandidatas: candidatas.length, actualizadas: 0 };
            }

            // 3. Actualizar receta-auditado en lotes
            const batchSize = CAFAPRO_DEFAULTS.CHUNK_UPDATE_AUDITORIA;
            let actualizadas = 0;

            for (let i = 0; i < idsParaActualizar.length; i += batchSize) {
                const chunkIds = idsParaActualizar.slice(i, i + batchSize);
                const updateRes = await this.auditoriaDataSource.query(
                    `
                    UPDATE "receta-auditado"
                    SET estado = true
                    WHERE id = ANY($1::int[]);
                    `,
                    [chunkIds],
                );
                actualizadas += updateRes[1] ?? chunkIds.length;
            }

            const duracionSeg = ((Date.now() - inicioTime) / 1000).toFixed(1);
            this.logger.log(
                `🏁 Sincronización Cafapro finalizada con éxito en ${duracionSeg}s: ${actualizadas} recetas marcadas en estado=true.`,
            );

            return { totalCandidatas: candidatas.length, actualizadas };
        } catch (error) {
            this.logger.error(
                '❌ Error durante la sincronización con Cafapro',
                error instanceof Error ? error.stack : String(error),
            );
            throw error;
        }
    }
}
