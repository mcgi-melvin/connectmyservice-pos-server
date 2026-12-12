/**
 * Phase 6 migration: flexible pricing. Run after migrate-phase5.js. Safe to run more than once.
 *  - product_units: any number of ways to sell a product (Piece, Pack, Dozen, Box, kg …), each with
 *    its own price, how many base units it takes from stock, and an optional barcode of its own.
 *  - product_unit_prices: price history per unit (the old product_prices rows are copied in).
 *  - products: base_unit, allow_decimal (sell by weight/volume), cost (per base unit);
 *    stock and low-stock threshold become decimals.
 *  - Money columns change from FLOAT to DECIMAL(10,2); quantities become DECIMAL(12,3).
 *  - Sold lines (transaction_items, order_items) keep a snapshot of the unit and the cost.
 *
 * Existing prices become units: "price" → a "Piece" unit (1 per sale), "price_per_pack" → a "Pack"
 * unit (pack_size per sale). The old product_prices table and pack_size column are left in place, unused.
 *
 * Usage (from the server folder):  node install/migrate-phase6.js
 */
require('dotenv').config()

const mysql = require('mysql2/promise')

const main = async () => {
    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        user: process.env.DB_USER,
        password: process.env.DB_PASS,
        database: process.env.DB_NAME,
        supportBigNumbers: true,
        bigNumberStrings: true,
        decimalNumbers: true,
    })
    const q = async (sql, params = []) => (await db.query(sql, params))[0]
    const log = (msg) => console.log(`- ${msg}`)
    const column = async (table, name) => (await q(
        `SELECT DATA_TYPE AS type, NUMERIC_SCALE AS scale, IS_NULLABLE AS nullable FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, name]
    ))[0] || null
    const tableExists = async (table) => (await q(
        `SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`, [table]
    )).length > 0
    const addColumn = async (table, name, definition) => {
        if( await column(table, name) ) return false
        await q(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        log(`added ${table}.${name}`)
        return true
    }
    /** Changes a column to DECIMAL(precision, scale) unless it already is one */
    const toDecimal = async (table, name, definition) => {
        const col = await column(table, name)
        if( !col ) throw new Error(`${table}.${name} is missing`)
        if( col.type === 'decimal' ) return
        await q(`ALTER TABLE ${table} MODIFY COLUMN ${name} ${definition}`)
        log(`${table}.${name} is now ${definition}`)
    }

    if( !await column('shops', 'plan_code') ) throw new Error('Run install/migrate-phase5.js first')

    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'ID'`
    ))[0]
    const TABLE_OPTS = `DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`

    /* ---------- Products ---------- */
    await addColumn('products', 'base_unit', "VARCHAR(10) NOT NULL DEFAULT 'pc' AFTER category_id")
    await addColumn('products', 'allow_decimal', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER base_unit')
    await addColumn('products', 'cost', 'DECIMAL(10,2) NULL AFTER allow_decimal')
    await toDecimal('products', 'stock', 'DECIMAL(12,3) NOT NULL DEFAULT 0')
    await toDecimal('products', 'low_stock_threshold', 'DECIMAL(12,3) NOT NULL DEFAULT 5')
    await toDecimal('stock_movements', 'quantity_change', 'DECIMAL(12,3) NOT NULL')
    await toDecimal('stock_movements', 'stock_after', 'DECIMAL(12,3) NOT NULL')

    /* ---------- Units ---------- */
    const newUnits = !await tableExists('product_units')
    await q(`CREATE TABLE IF NOT EXISTS product_units (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        shop_id VARCHAR(45) NOT NULL,
        product_id VARCHAR(45) NOT NULL,
        name VARCHAR(40) NOT NULL,
        units_per DECIMAL(12,3) NOT NULL DEFAULT 1,
        price DECIMAL(10,2) NOT NULL,
        barcode VARCHAR(100) NULL,
        is_default TINYINT(1) NOT NULL DEFAULT 0,
        sort INT NOT NULL DEFAULT 0,
        archived TINYINT(1) NOT NULL DEFAULT 0,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY product_units_product (product_id, archived, sort),
        KEY product_units_barcode (shop_id, barcode),
        FOREIGN KEY (shop_id) REFERENCES shops (ID),
        FOREIGN KEY (product_id) REFERENCES products (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS product_unit_prices (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        unit_id BIGINT NOT NULL,
        product_id VARCHAR(45) NOT NULL,
        price DECIMAL(10,2) NOT NULL,
        user_id VARCHAR(45) NULL,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY product_unit_prices_unit (unit_id, date_created),
        FOREIGN KEY (product_id) REFERENCES products (ID)
    ) ${TABLE_OPTS}`)
    log('product_units and product_unit_prices tables ready')

    if( newUnits ) {
        // Latest piece and pack price of every product
        const products = await q(`SELECT ID, shop_id, pack_size FROM products`)
        const prices = await q(`SELECT product_id, type, value, date_created FROM product_prices ORDER BY date_created ASC, ID ASC`)
        const byProduct = new Map()
        for( const p of prices ) {
            if( !byProduct.has(p.product_id) ) byProduct.set(p.product_id, { price: [], price_per_pack: [] })
            byProduct.get(p.product_id)[p.type].push(p)
        }
        let made = 0
        for( const product of products ) {
            const history = byProduct.get(product.ID)
            if( !history ) continue
            const packSize = Math.max(1, Number(product.pack_size) || 1)
            const plan = [
                { type: 'price', name: 'Piece', units_per: 1, sort: 0 },
                { type: 'price_per_pack', name: 'Pack', units_per: packSize, sort: 1 },
            ].filter(u => history[u.type].length)
            for( const [i, u] of plan.entries() ) {
                const rows = history[u.type]
                const latest = rows[rows.length - 1]
                await q(
                    `INSERT INTO product_units (shop_id, product_id, name, units_per, price, is_default, sort) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    [product.shop_id, product.ID, u.name, u.units_per, Math.round(Number(latest.value) * 100) / 100, i === 0 ? 1 : 0, u.sort]
                )
                const unit = (await q(`SELECT ID FROM product_units WHERE product_id = ? AND name = ? ORDER BY date_created DESC LIMIT 1`, [product.ID, u.name]))[0]
                for( const row of rows ) {
                    await q(`INSERT INTO product_unit_prices (unit_id, product_id, price, date_created) VALUES (?, ?, ?, ?)`,
                        [unit.ID, product.ID, Math.round(Number(row.value) * 100) / 100, row.date_created])
                }
                made++
            }
        }
        log(`made ${made} selling unit(s) from existing prices`)
    }

    /* ---------- Money and quantities ---------- */
    await toDecimal('transactions', 'amount_paid', 'DECIMAL(10,2) NOT NULL')
    await toDecimal('transaction_items', 'price', 'DECIMAL(10,2) NOT NULL')
    await toDecimal('transaction_items', 'quantity', 'DECIMAL(12,3) NOT NULL')
    await toDecimal('order_items', 'quantity', 'DECIMAL(12,3) NOT NULL')

    for( const table of ['transaction_items', 'order_items'] ) {
        await q(`ALTER TABLE ${table} MODIFY COLUMN price_type VARCHAR(20) NULL`)
        const added = await addColumn(table, 'unit_id', 'BIGINT NULL AFTER product_name')
        await addColumn(table, 'unit_name', 'VARCHAR(40) NULL AFTER unit_id')
        await addColumn(table, 'units_per', 'DECIMAL(12,3) NOT NULL DEFAULT 1 AFTER unit_name')
        await addColumn(table, 'cost', 'DECIMAL(10,2) NULL AFTER price')
        if( added ) {
            // Past lines: piece = 1 unit, pack = the product's pack size (best known value)
            await q(`UPDATE ${table} i INNER JOIN products p ON p.ID = i.product_id
                     SET i.unit_name = IF(i.price_type = 'price_per_pack', 'Pack', 'Piece'),
                         i.units_per = IF(i.price_type = 'price_per_pack', GREATEST(1, p.pack_size), 1)`)
            await q(`UPDATE ${table} i INNER JOIN product_units u ON u.product_id = i.product_id AND u.name = i.unit_name
                     SET i.unit_id = u.ID`)
            log(`linked past ${table} to units`)
        }
    }

    await db.end()
    console.log('Phase 6 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
