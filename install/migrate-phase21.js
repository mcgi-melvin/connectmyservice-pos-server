/**
 * Phase 21 migration: the shop owner arranges the online menu.
 * Run after migrate-phase20.js. Safe to run more than once.
 *  - product_categories.sort: order of the categories (lowest first; ties by name)
 *  - products.sort: order inside a category (lowest first; ties by name)
 *  - products.featured_rank: NULL = not featured; otherwise its place in the "Featured" row
 *  - products.online_hidden: 1 = sold at the register only, not shown on the online shop
 *  - shops.menu_grouped: 1 = the online shop lists products under category headings
 *
 * Usage (from the server folder):  node install/migrate-phase21.js
 * In Docker:                        docker compose exec server node install/migrate-phase21.js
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
    const hasColumn = async (table, name) => (await q(
        `SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, name]
    )).length > 0
    const addColumn = async (table, name, definition) => {
        if( await hasColumn(table, name) ) return
        await q(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        console.log(`- added ${table}.${name}`)
    }
    if( !await hasColumn('customers', 'ID') ) throw new Error('Run install/migrate-phase20.js first')

    await addColumn('product_categories', 'sort', 'INT NOT NULL DEFAULT 0 AFTER description')
    await addColumn('products', 'sort', 'INT NOT NULL DEFAULT 0 AFTER category_id')
    await addColumn('products', 'featured_rank', 'SMALLINT NULL AFTER sort')
    await addColumn('products', 'online_hidden', 'TINYINT(1) NOT NULL DEFAULT 0 AFTER featured_rank')
    await addColumn('shops', 'menu_grouped', 'TINYINT(1) NOT NULL DEFAULT 1')

    await db.end()
    console.log('Phase 21 migration complete.')
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
