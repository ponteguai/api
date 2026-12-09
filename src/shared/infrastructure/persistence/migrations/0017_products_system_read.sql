-- Maintenance jobs (storage sweep) read the image URLs of every tenant's products in the system scope.
create policy products_system_read on products for select using (app_is_system());
