import type { EmailSender } from '../../../shared/application/email-sender.port';
import type { StaffAlerts } from '../../../shared/application/staff-alerts.port';
import { renderOrderConfirmation, TEST_ORDER_NOTICE, TEST_SUBJECT_PREFIX } from '../../../shared/domain/email-templates';
import { formatBrl } from '../../../shared/domain/money';
import type { CheckoutNotifier } from '../application/ports';

type Log = (message: string) => void;

/** Order confirmation to the buyer (when they gave an e-mail) and a heads-up to the store's owners and admins. */
export class EmailCheckoutNotifier implements CheckoutNotifier {
  constructor(
    private readonly sender: EmailSender,
    private readonly alerts: StaffAlerts,
    private readonly log: Log,
  ) {}

  async orderPlaced(info: Parameters<CheckoutNotifier['orderPlaced']>[0]): Promise<void> {
    const tasks: Promise<void>[] = [
      this.alerts.notify(info.tenantId, {
        title: `${info.test ? TEST_SUBJECT_PREFIX : ''}Novo pedido online ${info.reference} - ${info.storeName}`,
        lines: [
          ...(info.test ? [TEST_ORDER_NOTICE] : []),
          `Cliente: ${info.customer.name}${info.customer.phone ? ` (${info.customer.phone})` : ''}`,
          ...info.items.map((item) => `${item.quantity} x ${item.description}`),
          `Total: ${formatBrl(info.totalCents)}`,
          info.checkoutUrl
            ? 'O link de pagamento já foi enviado ao cliente.'
            : info.onlinePayments
              ? 'Ainda não há link de pagamento: gere um no painel.'
              : 'A loja não tem pagamento online: entre em contato com o cliente para combinar o pagamento.',
        ],
        actionPath: '/orders',
        actionLabel: 'Ver pedidos',
      }),
    ];

    if (info.customer.email) {
      const to = info.customer.email;
      tasks.push(
        (async () => {
          try {
            const email = renderOrderConfirmation({
              storeName: info.storeName,
              reference: info.reference,
              lines: info.items.map((item) => ({
                description: item.description,
                quantity: item.quantity,
                unitPrice: formatBrl(item.unitPriceCents),
                total: formatBrl(item.unitPriceCents * item.quantity),
              })),
              total: formatBrl(info.totalCents),
              paymentUrl: info.checkoutUrl,
              storeUrl: info.storeUrl,
              test: info.test,
            });
            const result = await this.sender.send({
              to,
              ...email,
              fromName: info.storeName,
              // Buyers' replies go to the store, not to the platform
              ...(info.storeContactEmail ? { replyTo: info.storeContactEmail } : {}),
            });
            if (!result.success) this.log(`order confirmation not delivered: ${result.error}`);
          } catch (error) {
            this.log(`order confirmation failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        })(),
      );
    }
    await Promise.all(tasks);
  }
}
