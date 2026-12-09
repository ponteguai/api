-- Items keep the order they were entered in (ids are random, so ordering by id shuffled them).
alter table order_items add column position integer not null default 0;
