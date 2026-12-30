import { Global, Module } from '@nestjs/common';
import { ByokVaultService } from './byok-vault.service.js';

@Global()
@Module({
  providers: [ByokVaultService],
  exports: [ByokVaultService],
})
export class SecurityModule {}
