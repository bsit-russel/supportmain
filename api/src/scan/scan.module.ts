import { Global, Module } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module';
import type { AppConfig } from '../config/config';
import { FILE_STORAGE, LocalDiskStorage } from '../files/storage';
import { RealtimeModule } from '../realtime/realtime.module';
import { ClamdScanner, NoScanner, VIRUS_SCANNER, type VirusScanner } from './scanner';
import { ScanSweepService } from './scan-sweep.service';

/** Virus scanning of attachments with ClamAV, and the sweep that retries files it could not reach. */
@Global()
@Module({
  imports: [RealtimeModule],
  providers: [
    {
      provide: VIRUS_SCANNER,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig): VirusScanner =>
        config.clamav ? new ClamdScanner(config.clamav.host, config.clamav.port) : new NoScanner(),
    },
    {
      provide: FILE_STORAGE,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => new LocalDiskStorage(config.files.dir),
    },
    ScanSweepService,
  ],
  exports: [VIRUS_SCANNER],
})
export class ScanModule {}
