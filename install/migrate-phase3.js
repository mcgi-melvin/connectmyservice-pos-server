/**
 * Phase 3 migration: online storefront and orders. Run after migrate-shops.js and migrate-phase2.js.
 * Safe to run more than once.
 *  - shops: online ordering settings
 *  - transactions: source ('pos' or 'online')
 *  - new tables: orders, order_items
 *
 * Usage (from the server folder):  node install/migrate-phase3.js
 */
require('dotenv').config()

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
    const addColumn = async (table, column, definition) => {
        if( await columnExists(table, column) ) return
        await q(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
        log(`added ${table}.${column}`)
    }

    if( !await columnExists('products', 'archived') ) throw new Error('Run install/migrate-phase2.js first')

    // Keys referencing shops/transactions must match their charset/collation (see migrate-shops.js)
    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shops' AND COLUMN_NAME = 'ID'`
    ))[0]
    const TABLE_OPTS = `DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`

    await addColumn('shops', 'online_enabled', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER receipt_footer')
    await addColumn('shops', 'pickup_enabled', 'TINYINT(1) NOT NULL DEFAULT 1 AFTER online_enabled')
    await addColumn('shops', 'delivery_enabled', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER pickup_enabled')
    await addColumn('shops', 'delivery_fee', 'DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER delivery_enabled')
    await addColumn('shops', 'min_order', 'DECIMAL(10,2) NOT NULL DEFAULT 0 AFTER delivery_fee')
    await addColumn('shops', 'opening_hours', 'VARCHAR(255) NULL AFTER min_order')
    await addColumn('transactions', 'source', "ENUM('pos', 'online') NOT NULL DEFAULT 'pos' AFTER amount_paid")

    await q(`CREATE TABLE IF NOT EXISTS orders (
        ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
        shop_id VARCHAR(45) NOT NULL,
        number INT NOT NULL,
        token VARCHAR(45) NOT NULL UNIQUE,
        status ENUM('pending', 'confirmed', 'ready', 'completed', 'cancelled') NOT NULL DEFAULT 'pending',
        fulfillment ENUM('pickup', 'delivery') NOT NULL DEFAULT 'pickup',
        customer_name VARCHAR(100) NOT NULL,
        customer_phone VARCHAR(40) NOT NULL,
        customer_email VARCHAR(100),
        address VARCHAR(255),
        note VARCHAR(500),
        subtotal DECIMAL(10,2) NOT NULL,
        delivery_fee DECIMAL(10,2) NOT NULL DEFAULT 0,
        total DECIMAL(10,2) NOT NULL,
        cancel_reason VARCHAR(255),
        cancelled_by ENUM('customer', 'shop'),
        transaction_id VARCHAR(45),
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        date_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP() ON UPDATE CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        UNIQUE KEY orders_shop_number (shop_id, number),
        KEY orders_shop_status (shop_id, status),
        FOREIGN KEY (shop_id) REFERENCES shops (ID),
        FOREIGN KEY (transaction_id) REFERENCES transactions (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS order_items (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        order_id VARCHAR(45) NOT NULL,
        product_id VARCHAR(45) NOT NULL,
        product_name VARCHAR(100) NOT NULL,
        price_type VARCHAR(20) NOT NULL,
        price DECIMAL(10,2) NOT NULL,
        quantity INT NOT NULL,
        PRIMARY KEY (ID),
        FOREIGN KEY (order_id) REFERENCES orders (ID),
        FOREIGN KEY (product_id) REFERENCES products (ID)
    ) ${TABLE_OPTS}`)
    log('orders and order_items tables ready')

    await db.end()
    console.log('Phase 3 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
