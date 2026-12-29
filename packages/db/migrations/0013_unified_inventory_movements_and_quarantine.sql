-- Sprint 1: Unified MSI immutable movement ledger and damaged-return quarantine stock tracker.
BEGIN;

CREATE TABLE IF NOT EXISTS msi_inventory_movements (
    movement_id TEXT PRIMARY KEY,
    warehouse_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    movement_type TEXT NOT NULL
        CHECK (movement_type IN (
            'ALLOCATE',
            'RELEASE',
            'DISPATCH',
            'RESTOCK_RESELLABLE',
            'QUARANTINE_DAMAGED',
            'REVERT_RESTOCK',
            'RESERVE',
            'RELEASE_RESERVATION',
            'CONVERT_RESERVATION',
            'MANUAL_ADJUST'
        )),
    on_hand_delta INTEGER NOT NULL DEFAULT 0,
    reserved_delta INTEGER NOT NULL DEFAULT 0,
    allocated_delta INTEGER NOT NULL DEFAULT 0,
    reference_id TEXT,
    actor TEXT NOT NULL DEFAULT 'system',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_msi_movements_wh_variant
    ON msi_inventory_movements (warehouse_id, variant_id, created_at DESC);

CREATE TABLE IF NOT EXISTS msi_quarantine_stock (
    warehouse_id TEXT NOT NULL,
    variant_id TEXT NOT NULL,
    quantity_quarantined INTEGER NOT NULL DEFAULT 0 CHECK (quantity_quarantined >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (warehouse_id, variant_id)
);

COMMIT;
