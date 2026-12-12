/**
 * Phase 9 migration: modifiers / add-ons (size, sugar level, extra shot, toppings …) for coffee shops and eateries.
 * Run after migrate-phase8.js. Safe to run more than once.
 *  - modifier_groups: a shop's add-on groups (e.g. "Milk"), with how many options a customer must / may pick
 *  - modifier_options: the choices in a group (e.g. "Oat milk +25"), each can be marked sold out
 *  - product_modifier_groups: which groups a product offers
 *  - transaction_items / order_items: modifiers (JSON copy of what was picked) and note ("no onions")
 *
 * Usage (from the server folder):  node install/migrate-phase9.js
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
    const barcode = (await q(
        `SELECT IS_NULLABLE FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'barcode'`
    ))[0]
    if( !barcode || barcode.IS_NULLABLE !== 'YES' ) throw new Error('Run install/migrate-phase8.js first')

    // New tables use the same charset as products.ID so their foreign keys match
    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'products' AND COLUMN_NAME = 'ID'`
    ))[0]
    const TABLE_OPTS = `DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`

    await q(`CREATE TABLE IF NOT EXISTS modifier_groups (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        shop_id VARCHAR(45) NOT NULL,
        name VARCHAR(60) NOT NULL,
        min_select INT NOT NULL DEFAULT 0,
        max_select INT NOT NULL DEFAULT 1,
        sort INT NOT NULL DEFAULT 0,
        archived TINYINT(1) NOT NULL DEFAULT 0,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY modifier_groups_shop (shop_id, archived, sort),
        FOREIGN KEY (shop_id) REFERENCES shops (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS modifier_options (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        shop_id VARCHAR(45) NOT NULL,
        group_id BIGINT NOT NULL,
        name VARCHAR(60) NOT NULL,
        price DECIMAL(10,2) NOT NULL DEFAULT 0,
        is_default TINYINT(1) NOT NULL DEFAULT 0,
        available TINYINT(1) NOT NULL DEFAULT 1,
        sort INT NOT NULL DEFAULT 0,
        archived TINYINT(1) NOT NULL DEFAULT 0,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        KEY modifier_options_group (group_id, archived, sort),
        FOREIGN KEY (shop_id) REFERENCES shops (ID),
        FOREIGN KEY (group_id) REFERENCES modifier_groups (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS product_modifier_groups (
        product_id VARCHAR(45) NOT NULL,
        group_id BIGINT NOT NULL,
        sort INT NOT NULL DEFAULT 0,
        PRIMARY KEY (product_id, group_id),
        KEY product_modifier_groups_group (group_id),
        FOREIGN KEY (product_id) REFERENCES products (ID),
        FOREIGN KEY (group_id) REFERENCES modifier_groups (ID)
    ) ${TABLE_OPTS}`)
    console.log('- modifier tables ready')

    for( const table of ['transaction_items', 'order_items'] ) {
        if( !await hasColumn(table, 'modifiers') ) {
            await q(`ALTER TABLE ${table} ADD COLUMN modifiers TEXT NULL AFTER price_type`)
            console.log(`- added ${table}.modifiers`)
        }
        if( !await hasColumn(table, 'note') ) {
            await q(`ALTER TABLE ${table} ADD COLUMN note VARCHAR(200) NULL AFTER modifiers`)
            console.log(`- added ${table}.note`)
        }
    }

    await db.end()
    console.log('Phase 9 migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
