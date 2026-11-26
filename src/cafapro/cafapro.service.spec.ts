import { Test, TestingModule } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { getDataSourceToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CafaproService } from './cafapro.service';

describe('CafaproService', () => {
    let service: CafaproService;
    let mockAuditoriaDataSource: Partial<DataSource>;
    let mockConfigService: Partial<ConfigService>;
    let mockCafaproPoolQuery: jest.Mock;

    beforeEach(async () => {
        mockCafaproPoolQuery = jest.fn();

        mockAuditoriaDataSource = {
            query: jest.fn(),
        };

        mockConfigService = {
            get: jest.fn((key: string, defaultVal?: any) => defaultVal),
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                CafaproService,
                { provide: ConfigService, useValue: mockConfigService },
                {
                    provide: getDataSourceToken('postgresConnection'),
                    useValue: mockAuditoriaDataSource,
                },
            ],
        }).compile();

        service = module.get<CafaproService>(CafaproService);
        // Inyectar pool mock
        (service as any).cafaproPool = {
            query: mockCafaproPoolQuery,
            end: jest.fn(),
            on: jest.fn(),
        };
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it('debe salir temprano si no hay recetas candidatas pendientes', async () => {
        (mockAuditoriaDataSource.query as jest.Mock).mockResolvedValueOnce([]);

        const resultado = await service.sincronizarConCafapro(90);

        expect(resultado).toEqual({ totalCandidatas: 0, actualizadas: 0 });
        expect(mockCafaproPoolQuery).not.toHaveBeenCalled();
    });

    it('debe consultar Cafapro y actualizar recetas en receta-auditado cuando hay coincidencias', async () => {
        const candidatasMock = [
            { id: 101, codigo_autorizacion: 'AUTH123' },
            { id: 102, codigo_autorizacion: 'AUTH456' },
            { id: 103, codigo_autorizacion: 'AUTH789' },
        ];

        // 1. Consulta candidatas
        (mockAuditoriaDataSource.query as jest.Mock).mockResolvedValueOnce(candidatasMock);

        // 2. Consulta Cafapro: solo AUTH123 y AUTH789 tienen recepción
        mockCafaproPoolQuery.mockResolvedValueOnce({
            rows: [{ nro_referencia: 'AUTH123' }, { nro_referencia: 'AUTH789' }],
        });

        // 3. Update en auditoría
        (mockAuditoriaDataSource.query as jest.Mock).mockResolvedValueOnce([[], 2]);

        const resultado = await service.sincronizarConCafapro(90);

        expect(resultado.totalCandidatas).toBe(3);
        expect(resultado.actualizadas).toBe(2);

        // Verifica que se llamó a Cafapro con los códigos
        expect(mockCafaproPoolQuery).toHaveBeenCalledWith(
            expect.stringContaining('nro_referencia'),
            [['AUTH123', 'AUTH456', 'AUTH789']],
        );

        // Verifica que se ejecutó el UPDATE con los IDs 101 y 103
        expect(mockAuditoriaDataSource.query).toHaveBeenLastCalledWith(
            expect.stringContaining('UPDATE "receta-auditado"'),
            [[101, 103]],
        );
    });

    it('debe reportar 0 actualizadas si ninguna receta fue recibida en Cafapro', async () => {
        const candidatasMock = [{ id: 201, codigo_autorizacion: 'AUTH999' }];

        (mockAuditoriaDataSource.query as jest.Mock).mockResolvedValueOnce(candidatasMock);
        mockCafaproPoolQuery.mockResolvedValueOnce({ rows: [] });

        const resultado = await service.sincronizarConCafapro(90);

        expect(resultado.totalCandidatas).toBe(1);
        expect(resultado.actualizadas).toBe(0);
        // No debe ejecutar UPDATE si no hay IDs
        expect(mockAuditoriaDataSource.query).toHaveBeenCalledTimes(1);
    });
});
