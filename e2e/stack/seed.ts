import { createUser, provisionStore, type ProductSeed } from '../lib/platform.js';
import type { StackState } from '../lib/state.js';

export const DEMO_SLUG = 'demo';
export const DEMO_PRODUCT_COUNT = 30;

/** Catalog of the read-only demo store: 30 products (two catalog pages), a few with searchable words. */
export function demoProducts(): ProductSeed[] {
  const named: ProductSeed[] = [
    { name: 'Fone Bluetooth Aurora', priceCents: 15990, description: 'Fone sem fio com cancelamento de ruído.\nBateria de 30 horas.' },
    { name: 'Smartwatch Orion', priceCents: 29990, description: 'Relógio inteligente com GPS.' },
    { name: 'Perfume Ambar 100ml', priceCents: 24990, description: 'Fragrância importada.' },
  ];
  const generic = Array.from({ length: DEMO_PRODUCT_COUNT - named.length }, (_, index) => ({
    name: `Produto de teste ${String(index + 1).padStart(2, '0')}`,
    priceCents: 1000 + index * 150,
  }));
  return [...named, ...generic];
}

/** A second read-only store with 101 products: five catalog pages (numbered pager with a gap, last page with a single product). */
export const BIG_SLUG = 'catalogo-grande';
export const BIG_PRODUCT_COUNT = 101;

export async function seedBig(state: Omit<StackState, 'demo' | 'big'>): Promise<StackState['big']> {
  const products = Array.from({ length: BIG_PRODUCT_COUNT }, (_, index) => ({ name: `Item ${String(index + 1).padStart(3, '0')}`, priceCents: 1000 + index }));
  const seeded = await provisionStore(state, { label: 'big-owner', slug: BIG_SLUG, storeName: 'Catálogo Grande', products });
  return { slug: seeded.slug, total: products.length };
}

/** Creates the demo tenant, store and catalog through the API (owner user via a signed Clerk webhook, no SQL). */
export async function seedDemo(state: Omit<StackState, 'demo' | 'big'>): Promise<StackState['demo']> {
  const owner = await createUser(state, 'demo-owner');
  const seeded = await provisionStore(state, {
    user: owner,
    slug: DEMO_SLUG,
    storeName: 'Loja Demo',
    settings: { description: 'Loja de demonstração dos testes e2e', primaryColor: '#0f766e' },
    products: demoProducts(),
  });
  return {
    slug: seeded.slug,
    tenantId: seeded.tenantId,
    storeId: seeded.store.id,
    clerkUserId: owner.clerkUserId,
    ownerToken: owner.token,
    productIds: seeded.products.map((product) => product.id),
    productNames: seeded.products.map((product) => product.name),
  };
}
