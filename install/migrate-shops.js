/**
 * Phase 1 migration: single-shop -> multi-shop.
 *
 * Safe to run more than once. For an existing database it:
 *  1. creates the `shops` and `shop_members` tables
 *  2. adds a `shop_id` column to products, product_categories, product_brands and transactions
 *  3. creates one shop per user that already owns products or transactions (that user becomes its owner)
 *     and moves their products/transactions into it
 *  4. assigns categories/brands that have no shop to the oldest shop
 *  5. replaces the global UNIQUE(barcode) with UNIQUE(shop_id, barcode), and makes shop_id required
 *
 * Usage (from the server folder):  node install/migrate-shops.js
 */
require('dotenv').config()

const mysql = require('mysql2/promise')
const { slugify } = require('../core/helper')

const SCOPED_TABLES = ['products', 'product_categories', 'product_brands', 'transactions']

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

    const fkExists = async (table, column, refTable) => (await q(
        `SELECT 1 FROM information_schema.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ? AND REFERENCED_TABLE_NAME = ?`,
        [table, column, refTable]
    )).length > 0

    const uniqueSlug = async (name) => {
        const base = slugify(name) || 'shop'
        let slug = base, n = 1
        while( (await q(`SELECT 1 FROM shops WHERE slug = ?`, [slug])).length ) slug = `${base}-${++n}`
        return slug
    }

    // Keys that reference users.ID must use its exact charset/collation, which can differ from the
    // database default (e.g. a utf8mb3 database holding utf8mb4 tables)
    const idCol = (await q(
        `SELECT CHARACTER_SET_NAME AS cs, COLLATION_NAME AS co FROM information_schema.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'ID'`
    ))[0]
    if( !idCol ) throw new Error('users table not found: run install/tables.sql on a fresh database instead')
    const TABLE_OPTS = `DEFAULT CHARSET=${idCol.cs} COLLATE=${idCol.co}`
    const ID_TYPE = `VARCHAR(45) CHARACTER SET ${idCol.cs} COLLATE ${idCol.co}`

    // 1. New tables
    await q(`CREATE TABLE IF NOT EXISTS shops (
        ID VARCHAR(45) NOT NULL UNIQUE DEFAULT (SHA1(MD5(UUID()))),
        name VARCHAR(100) NOT NULL,
        slug VARCHAR(60) NOT NULL UNIQUE,
        owner_id VARCHAR(45) NOT NULL,
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        FOREIGN KEY (owner_id) REFERENCES users (ID)
    ) ${TABLE_OPTS}`)
    await q(`CREATE TABLE IF NOT EXISTS shop_members (
        ID BIGINT NOT NULL UNIQUE DEFAULT (UUID_SHORT()),
        shop_id VARCHAR(45) NOT NULL,
        user_id VARCHAR(45) NOT NULL,
        role ENUM('owner', 'manager', 'cashier') NOT NULL DEFAULT 'cashier',
        date_created TIMESTAMP DEFAULT CURRENT_TIMESTAMP(),
        PRIMARY KEY (ID),
        UNIQUE KEY shop_members_shop_user (shop_id, user_id),
        FOREIGN KEY (shop_id) REFERENCES shops (ID),
        FOREIGN KEY (user_id) REFERENCES users (ID)
    ) ${TABLE_OPTS}`)
    log('shops and shop_members tables ready')

    // 2. shop_id columns (nullable until backfilled)
    for( const table of SCOPED_TABLES ) {
        if( await columnExists(table, 'shop_id') ) continue
        await q(`ALTER TABLE ${table} ADD COLUMN shop_id ${ID_TYPE} NULL AFTER ID`)
        log(`added ${table}.shop_id`)
    }

    // 3. One shop per user who already has data, then move that data into it
    const owners = await q(`
        SELECT DISTINCT u.ID, u.username, u.first_name FROM users u
        WHERE u.ID IN (SELECT user_id FROM products WHERE shop_id IS NULL)
           OR u.ID IN (SELECT user_id FROM transactions WHERE shop_id IS NULL)`)

    for( const owner of owners ) {
        let shop = (await q(`SELECT ID FROM shops WHERE owner_id = ? ORDER BY date_created ASC LIMIT 1`, [owner.ID]))[0]
        if( !shop ) {
            const name = `${owner.first_name || owner.username}'s Shop`
            await q(`INSERT INTO shops (name, slug, owner_id) VALUES (?, ?, ?)`, [name, await uniqueSlug(name), owner.ID])
            shop = (await q(`SELECT ID FROM shops WHERE owner_id = ? ORDER BY date_created ASC LIMIT 1`, [owner.ID]))[0]
            log(`created shop "${name}" for ${owner.username}`)
        }
        await q(`INSERT IGNORE INTO shop_members (shop_id, user_id, role) VALUES (?, ?, 'owner')`, [shop.ID, owner.ID])
        for( const table of ['products', 'transactions'] ) {
            const res = await q(`UPDATE ${table} SET shop_id = ? WHERE user_id = ? AND shop_id IS NULL`, [shop.ID, owner.ID])
            if( res.affectedRows ) log(`moved ${res.affectedRows} ${table} into ${owner.username}'s shop`)
        }
    }

    // 4. Categories/brands had no owner: give them to the oldest shop
    const firstShop = (await q(`SELECT ID FROM shops ORDER BY date_created ASC LIMIT 1`))[0]
    for( const table of ['product_categories', 'product_brands'] ) {
        const orphans = (await q(`SELECT COUNT(*) AS n FROM ${table} WHERE shop_id IS NULL`))[0].n
        if( !orphans ) continue
        if( !firstShop ) {
            await q(`DELETE FROM ${table} WHERE shop_id IS NULL`)
            log(`removed ${orphans} ${table} (no shop exists to own them)`)
        } else {
            await q(`UPDATE ${table} SET shop_id = ? WHERE shop_id IS NULL`, [firstShop.ID])
            log(`assigned ${orphans} ${table} to the oldest shop`)
        }
    }

    // 5. Constraints
    if( await indexExists('products', 'barcode') ) {
        await q(`ALTER TABLE products DROP INDEX barcode`)
        log('dropped global unique barcode')
    }
    if( !await indexExists('products', 'products_shop_barcode') ) {
        await q(`ALTER TABLE products ADD UNIQUE KEY products_shop_barcode (shop_id, barcode)`)
        log('added unique (shop_id, barcode)')
    }
    for( const table of SCOPED_TABLES ) {
        await q(`ALTER TABLE ${table} MODIFY shop_id ${ID_TYPE} NOT NULL`)
        if( !await fkExists(table, 'shop_id', 'shops') ) {
            await q(`ALTER TABLE ${table} ADD FOREIGN KEY (shop_id) REFERENCES shops (ID)`)
            log(`added ${table}.shop_id foreign key`)
        }
    }

    await db.end()
    console.log('Multi-shop migration complete.')
}

main().catch(e => {
    console.error('Migration failed:', e.message)
    process.exit(1)
})
