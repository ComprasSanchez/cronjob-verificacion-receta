import { Module } from '@nestjs/common';
import { CafaproService } from './cafapro.service';

@Module({
    providers: [CafaproService],
    exports: [CafaproService],
})
export class CafaproModule {}
