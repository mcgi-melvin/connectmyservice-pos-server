/**
 * Phase 11 migration: shop onboarding (what kind of shop it is).
 * Run after migrate-phase10.js. Safe to run more than once.
 *  - shops.business_type: the kind of shop picked during onboarding (see core/shopTypes.js); NULL for older shops
 *  - shops.business_details: JSON of the extra details that kind of shop asks for
 *
 * Usage (from the server folder):  node install/migrate-phase11.js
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
    if( !await hasColumn('products', 'calories') ) throw new Error('Run install/migrate-phase10.js first')

    if( !await hasColumn('shops', 'business_type') ) {
        await q(`ALTER TABLE shops ADD COLUMN business_type VARCHAR(30) NULL AFTER owner_id`)
        console.log('- added shops.business_type')
    }
    if( !await hasColumn('shops', 'business_details') ) {
        await q(`ALTER TABLE shops ADD COLUMN business_details JSON NULL AFTER business_type`)
        console.log('- added shops.business_details')
    }

    await db.end()
    console.log('Phase 11 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
