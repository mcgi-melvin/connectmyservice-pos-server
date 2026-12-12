/**
 * Phase 16 migration: shop link history.
 * Run after migrate-phase15.js. Safe to run more than once.
 *  shop_slug_history
 *   - every link a shop has given up (slug UNIQUE, shop_id). A released link stays with its shop:
 *     no other shop can take it, old links and printed QR posters redirect to the current one,
 *     and the shop itself can switch back to it.
 *
 * Usage (from the server folder):  node install/migrate-phase16.js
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
    const column = async (table, name) => (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
        [table, name]
    ))[0] || null
    if( !await column('shops', 'qr_enabled') ) throw new Error('Run install/migrate-phase15.js first')

    // The foreign key needs the same character set and collation as shops.ID
    const id = await column('shops', 'ID')
    const exists = (await q(`SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'shop_slug_history'`)).length > 0
    if( !exists ) {
        await q(`CREATE TABLE shop_slug_history (
            ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
            slug VARCHAR(60) NOT NULL,
            shop_id VARCHAR(45) NOT NULL,
            date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
            PRIMARY KEY (ID),
            UNIQUE KEY shop_slug_history_slug (slug),
            KEY shop_slug_history_shop (shop_id),
            FOREIGN KEY (shop_id) REFERENCES shops (ID)
        ) DEFAULT CHARSET=${id.cs} COLLATE=${id.co}`)
        console.log('- created shop_slug_history')
    }

    await db.end()
    console.log('Phase 16 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
