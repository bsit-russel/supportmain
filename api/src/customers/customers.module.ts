import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module';
import { AuthModule } from '../auth/auth.module';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';

@Module({
  imports: [AuthModule, AccessModule],
  controllers: [CustomersController],
  providers: [CustomersService],
})
export class CustomersModule {}
