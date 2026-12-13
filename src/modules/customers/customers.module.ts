import { Module } from '@nestjs/common';
import { TENANT_TRANSACTION_RUNNER, type TenantTransactionRunner } from '../../shared/application/tenant-transaction-runner.port';
import { IdentityModule } from '../identity/identity.module';
import { AUDIT_LOGGER, type AuditLogger } from '../audit/application/audit';
import { CUSTOMER_REPOSITORY, type CustomerRepository } from './application/ports';
import { CreateCustomer, GetCustomer, ListCustomers, UpdateCustomer } from './application/use-cases';
import { CUSTOMER_PRIVACY_REPOSITORY, type CustomerPrivacyRepository } from './application/privacy-ports';
import { EraseCustomerData, ExportCustomerData } from './application/privacy-use-cases';
import { CustomersController } from './infrastructure/customers.controller';
import { DrizzleCustomerPrivacyRepository } from './infrastructure/drizzle-customer-privacy.repository';
import { DrizzleCustomerRepository } from './infrastructure/drizzle-customer.repository';

@Module({
  imports: [IdentityModule],
  controllers: [CustomersController],
  providers: [
    { provide: CUSTOMER_REPOSITORY, useClass: DrizzleCustomerRepository },
    { provide: CUSTOMER_PRIVACY_REPOSITORY, useClass: DrizzleCustomerPrivacyRepository },
    {
      provide: ExportCustomerData,
      inject: [TENANT_TRANSACTION_RUNNER, CUSTOMER_REPOSITORY, CUSTOMER_PRIVACY_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, customers: CustomerRepository, privacy: CustomerPrivacyRepository, audit: AuditLogger) =>
        new ExportCustomerData(runner, customers, privacy, audit),
    },
    {
      provide: EraseCustomerData,
      inject: [TENANT_TRANSACTION_RUNNER, CUSTOMER_REPOSITORY, CUSTOMER_PRIVACY_REPOSITORY, AUDIT_LOGGER],
      useFactory: (runner: TenantTransactionRunner, customers: CustomerRepository, privacy: CustomerPrivacyRepository, audit: AuditLogger) =>
        new EraseCustomerData(runner, customers, privacy, audit),
    },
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
