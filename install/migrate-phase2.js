/**
 * Phase 2 migration: owner dashboard. Run after install/migrate-shops.js. Safe to run more than once.
 *  - products: archived flag, category_id (-> product_categories, cleared when the category is deleted)
 *  - shops: address, phone, receipt_footer
 *  - product_categories: description becomes optional
 *
 * Usage (from the server folder):  node install/migrate-phase2.js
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
    const constraintExists = async (table, name) => (await q(
        `SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?`,
        [table, name]
    )).length > 0

    if( !await columnExists('products', 'shop_id') )
        throw new Error('Run install/migrate-shops.js first')

    const addColumn = async (table, column, definition) => {
        if( await columnExists(table, column) ) return
        await q(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
        log(`added ${table}.${column}`)
    }

    await addColumn('products', 'category_id', 'BIGINT NULL AFTER name')
    await addColumn('products', 'archived', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER category_id')
    if( !await constraintExists('products', 'products_category_fk') ) {
        await q(`ALTER TABLE products ADD CONSTRAINT products_category_fk FOREIGN KEY (category_id) REFERENCES product_categories (ID) ON DELETE SET NULL`)
        log('added products.category_id foreign key')
    }

    await addColumn('shops', 'address', 'VARCHAR(255) NULL AFTER owner_id')
    await addColumn('shops', 'phone', 'VARCHAR(40) NULL AFTER address')
    await addColumn('shops', 'receipt_footer', 'VARCHAR(255) NULL AFTER phone')

    await q(`ALTER TABLE product_categories MODIFY description VARCHAR(500) NULL`)

    await db.end()
    console.log('Phase 2 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
