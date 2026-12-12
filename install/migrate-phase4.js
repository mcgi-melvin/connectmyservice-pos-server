/**
 * Phase 4 migration: stock, payments, notifications, receipts, audit log. Run after migrate-phase3.js.
 * Safe to run more than once.
 *  - products: stock tracking columns
 *  - shops: payment + notification settings
 *  - transactions: per-shop receipt numbers (existing sales are numbered in date order) + share token
 *  - orders: payment columns, stock reservation flag
 *  - new tables: stock_movements, audit_log, password_resets
 *
 * Usage (from the server folder):  node install/migrate-phase4.js
 */
require('dotenv').config()

const crypto = require('crypto')
const mysql = require('mysql2/promise')

const main = async () => {
    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASS,
        database: process.env.DB_NAME,
    })
    const q = async (sql, params = []) => (await db.query(sql, params))[0]
    const log = (msg) => console.log(`- ${msg}`)
    const columnExists = async (table, column) => (await q(
        `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, column]
    )).length > 0
    const indexExists = async (table, index) => (await q(
        `SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
        [table, index]
    )).length > 0
    const addColumn = async (table, column, definition) => {
        if( await columnExists(table, column) ) return
        await q(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
        log(`added ${table}.${column}`)
    }

    if( !await columnExists('transactions', 'source') ) throw new Error('Run install/migrate-phase3.js first')

    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'ID'`
    ))[0]
    const TABLE_OPTS = `DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`

    // Products: stock
    await addColumn('products', 'track_stock', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER archived')
    await addColumn('products', 'stock', 'INT NOT NULL DEFAULT 0 AFTER track_stock')
    await addColumn('products', 'low_stock_threshold', 'INT NOT NULL DEFAULT 5 AFTER stock')
    await addColumn('products', 'pack_size', 'INT NOT NULL DEFAULT 1 AFTER low_stock_threshold')

    // Shops: payments + notifications
    await addColumn('shops', 'hide_out_of_stock', 'TINYINT(1) NOT NULL DEFAULT 1 AFTER opening_hours')
    await addColumn('shops', 'payments_enabled', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER hide_out_of_stock')
    await addColumn('shops', 'paymongo_secret_enc', 'TEXT NULL AFTER payments_enabled')
    await addColumn('shops', 'paymongo_mode', "VARCHAR(10) NULL AFTER paymongo_secret_enc")
    await addColumn('shops', 'notify_email', 'VARCHAR(100) NULL AFTER paymongo_mode')

    // Transactions: receipt numbers + public share token
    await addColumn('transactions', 'receipt_no', 'INT NULL AFTER ID')
    await addColumn('transactions', 'public_token', 'VARCHAR(45) NULL AFTER receipt_no')
    const unnumbered = await q(`SELECT ID, shop_id FROM transactions WHERE receipt_no IS NULL ORDER BY date_created ASC, ID ASC`)
    if( unnumbered.length ) {
        const next = {}
        for( const row of await q(`SELECT shop_id, COALESCE(MAX(receipt_no), 0) AS n FROM transactions GROUP BY shop_id`) ) next[row.shop_id] = Number(row.n)
        for( const tx of unnumbered ) {
            next[tx.shop_id] = (next[tx.shop_id] || 0) + 1
            await q(`UPDATE transactions SET receipt_no = ? WHERE ID = ?`, [next[tx.shop_id], tx.ID])
        }
        log(`numbered ${unnumbered.length} existing receipts`)
    }
    const untokened = await q(`SELECT ID FROM transactions WHERE public_token IS NULL`)
    for( const tx of untokened ) await q(`UPDATE transactions SET public_token = ? WHERE ID = ?`, [crypto.randomBytes(20).toString('hex'), tx.ID])
    if( untokened.length ) log(`gave ${untokened.length} receipts a share link`)
    if( !await indexExists('transactions', 'transactions_shop_receipt') ) {
        await q(`ALTER TABLE transactions ADD UNIQUE KEY transactions_shop_receipt (shop_id, receipt_no)`)
        log('added unique (shop_id, receipt_no)')
    }
    if( !await indexExists('transactions', 'transactions_public_token') ) {
        await q(`ALTER TABLE transactions ADD UNIQUE KEY transactions_public_token (public_token)`)
    }

    // Orders: payments + stock reservation
    await addColumn('orders', 'payment_method', "ENUM('cash', 'online') NOT NULL DEFAULT 'cash' AFTER fulfillment")
    await addColumn('orders', 'payment_status', "ENUM('unpaid', 'pending', 'paid', 'failed') NOT NULL DEFAULT 'unpaid' AFTER payment_method")
    await addColumn('orders', 'paymongo_session_id', 'VARCHAR(100) NULL AFTER payment_status')
    await addColumn('orders', 'paid_at', 'TIMESTAMP NULL AFTER paymongo_session_id')
    await addColumn('orders', 'stock_reserved', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER paid_at')
    await addColumn('orders', 'paymongo_checkout_url', 'VARCHAR(255) NULL AFTER paymongo_session_id')
    const cancelledBy = (await q(
        `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders' AND COLUMN_NAME = 'cancelled_by'`
    ))[0]
    if( cancelledBy && !cancelledBy.t.includes("'system'") ) {
        await q(`ALTER TABLE orders MODIFY cancelled_by ENUM('customer', 'shop', 'system') NULL`)
        log("orders.cancelled_by accepts 'system'")
    }

    await q(`CREATE TABLE IF NOT EXISTS stock_movements (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        shop_id VARCHAR(45) NOT NULL,
        product_id VARCHAR(45) NOT NULL,
        quantity_change INT NOT NULL,
        stock_after INT NOT NULL,
        reason ENUM('sale', 'online_order', 'order_cancelled', 'restock', 'adjustment', 'damaged', 'return', 'initial') NOT NULL,
        note VARCHAR(255),
        reference VARCHAR(45),
        user_id VARCHAR(45),
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY stock_movements_product (product_id, date_created),
        FOREIGN KEY (shop_id) REFERENCES shops (ID),
        FOREIGN KEY (product_id) REFERENCES products (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS audit_log (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        shop_id VARCHAR(45) NOT NULL,
        user_id VARCHAR(45),
        action VARCHAR(50) NOT NULL,
        entity VARCHAR(30) NOT NULL,
        entity_id VARCHAR(45),
        summary VARCHAR(255) NOT NULL,
        details TEXT,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY audit_log_shop (shop_id, date_created),
        FOREIGN KEY (shop_id) REFERENCES shops (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS password_resets (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        user_id VARCHAR(45) NOT NULL,
        token_hash CHAR(64) NOT NULL UNIQUE,
        expires BIGINT NOT NULL,
        used TINYINT(1) NOT NULL DEFAULT 0,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        FOREIGN KEY (user_id) REFERENCES users (ID)
    ) ${TABLE_OPTS}`)
    log('stock_movements, audit_log and password_resets tables ready')

    await db.end()
    console.log('Phase 4 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
