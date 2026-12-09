import { Module } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { CUSTOMER_REPOSITORY, type CustomerRepository } from './application/ports';
import { CreateCustomer, GetCustomer, ListCustomers, UpdateCustomer } from './application/use-cases';
import { CustomersController } from './infrastructure/customers.controller';
import { DrizzleCustomerRepository } from './infrastructure/drizzle-customer.repository';

@Module({
  imports: [IdentityModule],
  controllers: [CustomersController],
  providers: [
    { provide: CUSTOMER_REPOSITORY, useClass: DrizzleCustomerRepository },
    {
      provide: CreateCustomer,
      inject: [TENANT_TRANSACTION_RUNNER, CUSTOMER_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, customers: CustomerRepository, audit: AuditLogger) =>
        new CreateCustomer(runner, customers, undefined, undefined, audit),
    },
    {
      provide: ListCustomers,
      inject: [TENANT_TRANSACTION_RUNNER, CUSTOMER_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, customers: CustomerRepository) =>
        new ListCustomers(runner, customers),
    },
    {
      provide: GetCustomer,
      inject: [TENANT_TRANSACTION_RUNNER, CUSTOMER_REPOSITORY],
      useFactory: (runner: TenantTransactionRunner, customers: CustomerRepository) => new GetCustomer(runner, customers),
    },
    {
      provide: UpdateCustomer,
      inject: [TENANT_TRANSACTION_RUNNER, CUSTOMER_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, customers: CustomerRepository, audit: AuditLogger) =>
        new UpdateCustomer(runner, customers, audit),
    },
  ],
  exports: [CUSTOMER_REPOSITORY, ListCustomers, GetCustomer, UpdateCustomer],
})
export class CustomersModule {}
