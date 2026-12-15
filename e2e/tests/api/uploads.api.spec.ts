import { ApiClient, ApiError } from '../../lib/api.js';
import { MEDIA_BASE, mediaToApi } from '../../lib/config.js';
import { solidPng } from '../../lib/png.js';
import { createUser, type Product } from '../../lib/platform.js';
import { putToTicket, requestUploadTicket, uploadImage } from '../../lib/uploads.js';
import { expect, test } from '../fixtures/api.js';

const PNG = solidPng(16, 16, [200, 30, 60]);

test.describe('image uploads (local storage adapter)', () => {
  test('a ticket points to https storage under the store, with the type and the size limit', async ({ provision }) => {
    const shop = await provision();
    const ticket = await requestUploadTicket(shop.api, shop.store.id, { contentType: 'image/png', sizeBytes: PNG.length, purpose: 'product' });

    expect(ticket.method).toBe('PUT');
    expect(ticket.headers).toMatchObject({ 'Content-Type': 'image/png' });
    expect(ticket.maxBytes).toBe(5 * 1024 * 1024);
    expect(Date.parse(ticket.expiresAt)).toBeGreaterThan(Date.now());
    // <tenant>/<store>/<purpose>/<uuid>.<ext>: random, one prefix per tenant
    expect(ticket.publicUrl).toMatch(new RegExp(`^${MEDIA_BASE}/${shop.tenantId}/${shop.store.id}/product/[0-9a-f-]{36}\\.png$`));
    expect(ticket.uploadUrl.startsWith(ticket.publicUrl)).toBe(true);
  });

  test('upload by PUT, serve the file back with safe headers, and attach it to a product', async ({ provision }) => {
    const shop = await provision();
    const ticket = await uploadImage(shop.api, shop.store.id, PNG);

    const served = await fetch(mediaToApi(ticket.publicUrl));
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/png');
    expect(served.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true);

    const created = await shop.api.post<Product & { imageUrls: string[] }>('/products', { sku: `IMG-${Date.now()}`, name: 'Produto ilustrado', retailPriceCents: 2500, imageUrls: [ticket.publicUrl] });
    expect(created.imageUrls).toEqual([ticket.publicUrl]);

    // A second image replaces the list on PATCH, and what the public API shows is exactly what was saved
    const second = await uploadImage(shop.api, shop.store.id, solidPng(8, 8, [0, 120, 200]));
    await shop.api.patch(`/products/${created.id}`, { imageUrls: [ticket.publicUrl, second.publicUrl] });
    await shop.api.put(`/stores/${shop.store.id}/products/${created.id}`, { visible: true, position: 0 });
    const pub = await new ApiClient(shop.api.baseUrl).get<{ id: string; imageUrls: string[] }>(`/public/stores/${shop.slug}/products/${created.id}`, { anonymous: true });
    expect(pub.imageUrls).toEqual([ticket.publicUrl, second.publicUrl]);
  });

  test('a store logo can be an uploaded image', async ({ provision }) => {
    const shop = await provision();
    const ticket = await uploadImage(shop.api, shop.store.id, PNG, { purpose: 'logo' });
    expect(ticket.publicUrl).toContain('/logo/');
    await shop.api.patch(`/stores/${shop.store.id}`, { logoUrl: ticket.publicUrl });
    const profile = await new ApiClient(shop.api.baseUrl).get<{ logoUrl: string }>(`/public/stores/${shop.slug}`, { anonymous: true });
    expect(profile.logoUrl).toBe(ticket.publicUrl);
  });

  test('home banners use uploaded pictures, and the public profile shows only the visible ones', async ({ provision }) => {
    const shop = await provision();
    const wide = await uploadImage(shop.api, shop.store.id, PNG, { purpose: 'banner' });
    const phone = await uploadImage(shop.api, shop.store.id, solidPng(8, 8, [0, 120, 200]), { purpose: 'banner' });
    const hour = 60 * 60 * 1000;
    const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

    const saved = await shop.api.patch<{ banners: { id: string; imageUrl: string }[] }>(`/stores/${shop.store.id}`, {
      banners: [
        { imageUrl: wide.publicUrl, mobileImageUrl: phone.publicUrl, alt: 'Coleção', title: 'Nova coleção', ctaLabel: 'Ver', link: '/perfumes' },
        { imageUrl: wide.publicUrl, alt: 'Atacado', link: 'https://wa.me/5545999990000' },
        { imageUrl: wide.publicUrl, alt: 'Ainda não', startsAt: iso(hour) },
        { imageUrl: wide.publicUrl, alt: 'Já passou', endsAt: iso(-hour) },
        { imageUrl: wide.publicUrl, alt: 'Desligado', active: false },
      ],
    });
    expect(saved.banners).toHaveLength(5);

    const profile = await new ApiClient(shop.api.baseUrl).get<{ banners: Record<string, unknown>[] }>(`/public/stores/${shop.slug}`, { anonymous: true });
    expect(profile.banners.map((banner) => banner.alt)).toEqual(['Coleção', 'Atacado']);
    expect(profile.banners[0]).toMatchObject({ imageUrl: wide.publicUrl, mobileImageUrl: phone.publicUrl, title: 'Nova coleção', ctaLabel: 'Ver', link: '/perfumes', tone: 'dark', position: 'right' });
    expect(profile.banners[1]).toMatchObject({ mobileImageUrl: null, title: null, link: 'https://wa.me/5545999990000' });
    expect(profile.banners[0]).not.toHaveProperty('startsAt');
    expect(profile.banners[0]).not.toHaveProperty('active');

    // The owner still reads all of them, with the schedule; an empty list removes every banner
    const owner = await shop.api.get<{ banners: unknown[] }>(`/stores/${shop.store.id}`);
    expect(owner.banners).toHaveLength(5);
    await shop.api.patch(`/stores/${shop.store.id}`, { banners: [] });
    expect((await new ApiClient(shop.api.baseUrl).get<{ banners: unknown[] }>(`/public/stores/${shop.slug}`, { anonymous: true })).banners).toEqual([]);
  });

  test('refuses banners with an unsafe link, a button without a link, a picture that was never uploaded or too many', async ({ provision }) => {
    const shop = await provision();
    const picture = 'https://cdn.example.com/a.jpg';
    const save = (banners: unknown[]) => shop.api.patch(`/stores/${shop.store.id}`, { banners });
    await expect(save([{ imageUrl: picture, alt: 'x', link: 'javascript:alert(1)' }])).rejects.toMatchObject({ status: 400 });
    await expect(save([{ imageUrl: picture, alt: 'x', link: '//evil.example.com' }])).rejects.toMatchObject({ status: 400 });
    await expect(save([{ imageUrl: picture, alt: 'x', ctaLabel: 'Ver' }])).rejects.toMatchObject({ status: 400 });
    await expect(save([{ imageUrl: picture, alt: 'x', startsAt: '2026-12-26T00:00:00Z', endsAt: '2026-12-25T00:00:00Z' }])).rejects.toMatchObject({ status: 400 });
    await expect(save(Array.from({ length: 7 }, () => ({ imageUrl: picture, alt: 'x' })))).rejects.toMatchObject({ status: 400 });
    const ticket = await requestUploadTicket(shop.api, shop.store.id, { contentType: 'image/png', sizeBytes: PNG.length, purpose: 'banner' });
    await expect(save([{ imageUrl: ticket.publicUrl, alt: 'x' }])).rejects.toMatchObject({ status: 400 });
  });

  test('refuses types outside the allowlist, oversized files and unknown purposes', async ({ provision }) => {
    const shop = await provision();
    for (const contentType of ['image/svg+xml', 'image/gif', 'text/html', 'application/pdf']) {
      await expect(requestUploadTicket(shop.api, shop.store.id, { contentType, sizeBytes: 1000, purpose: 'product' }), contentType).rejects.toMatchObject({ status: 400 });
    }
    for (const type of ['image/jpeg', 'image/webp', 'image/avif']) {
      const ticket = await requestUploadTicket(shop.api, shop.store.id, { contentType: type, sizeBytes: 1000, purpose: 'banner' });
      expect(ticket.publicUrl).toMatch(/\.(jpg|jpeg|webp|avif)$/);
    }
    await expect(requestUploadTicket(shop.api, shop.store.id, { contentType: 'image/png', sizeBytes: 6 * 1024 * 1024, purpose: 'product' })).rejects.toMatchObject({ status: 400 });
    await expect(requestUploadTicket(shop.api, shop.store.id, { contentType: 'image/png', sizeBytes: 1000, purpose: 'avatar' as never })).rejects.toMatchObject({ status: 400 });
  });

  test('bytes that are not the declared image type, and tampered grants, are refused', async ({ provision }) => {
    const shop = await provision();
    const ticket = await requestUploadTicket(shop.api, shop.store.id, { contentType: 'image/png', sizeBytes: 64, purpose: 'product' });

    const notAnImage = await putToTicket(ticket, Buffer.from('<script>alert(1)</script>'.padEnd(64, ' ')));
    expect(notAnImage.status).toBeGreaterThanOrEqual(400);
    expect(notAnImage.status).toBeLessThan(500);
    // ...and nothing was stored: referencing the URL is refused
    await expect(shop.api.post('/products', { sku: `NOPE-${Date.now()}`, name: 'Sem arquivo', retailPriceCents: 100, imageUrls: [ticket.publicUrl] })).rejects.toMatchObject({ status: 400 });

    const good = await requestUploadTicket(shop.api, shop.store.id, { contentType: 'image/png', sizeBytes: PNG.length, purpose: 'product' });
    const tampered = { ...good, uploadUrl: good.uploadUrl.replace(/sig=[0-9a-f]+/, `sig=${'0'.repeat(64)}`) };
    expect((await putToTicket(tampered, PNG)).status).toBeGreaterThanOrEqual(400);
    const wrongType = await putToTicket(good, PNG, { 'Content-Type': 'image/jpeg' });
    expect(wrongType.status).toBeGreaterThanOrEqual(400);

    // The untouched ticket still works, so the failures above did not consume it
    expect((await putToTicket(good, PNG)).ok).toBe(true);
  });

  test("uploads are tenant-scoped: no tickets for another tenant's store, no borrowing its images, no unknown files", async ({ provision, stack }) => {
    const [mine, theirs] = await Promise.all([provision(), provision()]);

    await expect(requestUploadTicket(mine.api, theirs.store.id, { contentType: 'image/png', sizeBytes: 100, purpose: 'product' })).rejects.toMatchObject({ status: 404 });
    await expect(requestUploadTicket(new ApiClient(stack.urls.api), mine.store.id, { contentType: 'image/png', sizeBytes: 100, purpose: 'product' })).rejects.toMatchObject({ status: 401 });

    const theirImage = await uploadImage(theirs.api, theirs.store.id, PNG);
    await expect(mine.api.post('/products', { sku: `STEAL-${Date.now()}`, name: 'Roubado', retailPriceCents: 100, imageUrls: [theirImage.publicUrl] })).rejects.toMatchObject({ status: 400 });

    // Right shape and own prefix, but never uploaded
    const ghost = `${MEDIA_BASE}/${mine.tenantId}/${mine.store.id}/product/00000000-0000-4000-8000-000000000000.png`;
    await expect(mine.api.post('/products', { sku: `GHOST-${Date.now()}`, name: 'Fantasma', retailPriceCents: 100, imageUrls: [ghost] })).rejects.toMatchObject({ status: 400 });
    // Path tricks on our storage are refused too
    const traversal = `${MEDIA_BASE}/${mine.tenantId}/../${theirs.tenantId}/x.png`;
    await expect(mine.api.post('/products', { sku: `TRAV-${Date.now()}`, name: 'Truque', retailPriceCents: 100, imageUrls: [traversal] })).rejects.toBeInstanceOf(ApiError);

    // Any other https image is still accepted as before
    const external = await mine.api.post<{ imageUrls: string[] }>('/products', { sku: `EXT-${Date.now()}`, name: 'Externo', retailPriceCents: 100, imageUrls: ['https://cdn.exemplo.com.br/a.png'] });
    expect(external.imageUrls).toEqual(['https://cdn.exemplo.com.br/a.png']);
  });

  test('a team member without catalog permission cannot ask for tickets', async ({ provision, stack }) => {
    const shop = await provision();
    // A second user joins the tenant as "support" through the invitation flow
    const invited = await createUser(stack, 'support');
    const invitation = await shop.api.post<{ token: string }>('/team/invitations', { email: invited.email, role: 'support' });
    await invited.client.post('/invitations/accept', { token: invitation.token });
    const asSupport = invited.client.withTenant(shop.tenantId);
    await expect(requestUploadTicket(asSupport, shop.store.id, { contentType: 'image/png', sizeBytes: 100, purpose: 'product' })).rejects.toMatchObject({ status: 403 });
  });
});
