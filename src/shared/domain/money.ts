const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

/** Integer cents -> "R$ 1.234,56". */
export function formatBrl(cents: number): string {
  return brl.format(cents / 100);
}
