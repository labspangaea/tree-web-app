# Examples: orders with a deleted coupon (backend#41)

**Today:** the payment worker reads the order's coupon again (`src/pay/worker.ts:88`) to log its name. When it is deleted, the worker stops.

1. **Given** an order whose coupon was deleted, **when** the customer pays, **then** it is paid, with the discount it was made with.
2. **Given** an order without a coupon, **when** the customer pays, **then** nothing changes.
3. **Given** a deleted coupon, **when** a new order uses its code, **then** it is refused, as today.

**Open, asked in the bell:** is the deleted coupon's name still on the receipt?
