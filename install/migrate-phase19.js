/**
 * Phase 19 migration: show an add-on option on some of its group's products only (e.g. Extra rice on rice meals, not on noodles).
 * Run after migrate-phase18.js. Safe to run more than once.
 *  - modifier_options.show_on: 'all' (every product the group is on, as before), 'only' (just the listed products) or 'except' (all but the listed ones)
 *  - modifier_option_products: the products listed for an option
 *
 * Usage (from the server folder):  node install/migrate-phase19.js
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
    if( !await hasColumn('modifier_options', 'max_quantity') ) throw new Error('Run install/migrate-phase18.js first')

    if( !await hasColumn('modifier_options', 'show_on') ) {
        await q(`ALTER TABLE modifier_options ADD COLUMN show_on VARCHAR(10) NOT NULL DEFAULT 'all' AFTER max_quantity`)
        console.log('- added modifier_options.show_on')
    }

    // Same charset as products.ID so the foreign key matches
    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'ID'`
    ))[0]
    await q(`CREATE TABLE IF NOT EXISTS modifier_option_products (
        option_id BIGINT NOT NULL,
        product_id VARCHAR(45) NOT NULL,
        PRIMARY KEY (option_id, product_id),
        KEY modifier_option_products_product (product_id),
        FOREIGN KEY (option_id) REFERENCES modifier_options (ID),
        FOREIGN KEY (product_id) REFERENCES products (ID)
    ) DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`)
    console.log('- modifier_option_products ready')

    await db.end()
    console.log('Phase 19 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
