/**
 * Data migration: give the main grocery shop's products their categories (done on the Docker database 2026-12-15),
 * and drop the stray non-breaking space at the end of its "Spices" category name.
 * Safe to run more than once. It only fills in products that have NO category yet, so it never undoes a
 * category someone has set by hand on the target database.
 *
 * Each product is found by ID, then by barcode, then by exact name, within the shop.
 * Categories are found by name within the shop, so their IDs may differ between databases.
 *
 * Usage (from the server folder):
 *   node install/migrate-categorize-products.js            dry run: shows what would change, changes nothing
 *   node install/migrate-categorize-products.js --apply    makes the changes
 * In Docker:  docker compose exec server node install/migrate-categorize-products.js [--apply]
 */
require('dotenv').config()

const mysql = require('mysql2/promise')
const mapping = require('./data/main-shop-product-categories.json')

const SHOP_ID = '643d1c1a6950dfcd88e72436e524b1683d4b0de9'
const APPLY = process.argv.includes('--apply')

const main = async () => {
    const db = await mysql.createConnection({
        host: process.env.DB_HOST,
        port: process.env.DB_PORT || 3306,
        user: process.env.DB_USER,
        password: process.env.DB_PASS,
        database: process.env.DB_NAME,
        supportBigNumbers: true,
        bigNumberStrings: true,
        charset: 'utf8mb4',
    })
    const q = async (sql, params = []) => (await db.query(sql, params))[0]

    if( !(await q('SELECT 1 FROM shops WHERE ID = ?', [SHOP_ID])).length ) {
        throw new Error(`Shop ${SHOP_ID} is not in database "${process.env.DB_NAME}"`)
    }
    console.log(APPLY ? 'Applying changes' : 'Dry run (add --apply to make the changes)')

    await db.beginTransaction()
    try {
        // 1. "Spices " -> "Spices" (any category name in this shop with stray outer whitespace)
        const odd = await q(
            `SELECT ID, name FROM product_categories WHERE shop_id = ? AND name REGEXP '^[[:space:] ]|[[:space:] ]$'`,
            [SHOP_ID]
        )
        for( const c of odd ) {
            const clean = c.name.replace(/^[\s ]+|[\s ]+$/g, '')
            console.log(`- category name ${JSON.stringify(c.name)} -> ${JSON.stringify(clean)}`)
            await q('UPDATE product_categories SET name = ? WHERE ID = ?', [clean, c.ID])
        }

        // 2. Category IDs by name
        const cats = new Map((await q('SELECT ID, name FROM product_categories WHERE shop_id = ?', [SHOP_ID]))
            .map(c => [c.name.replace(/^[\s ]+|[\s ]+$/g, ''), c.ID]))
        const missingCats = [...new Set(mapping.map(m => m.category))].filter(n => !cats.has(n))
        if( missingCats.length ) throw new Error(`Categories missing in this shop: ${missingCats.join(', ')}`)

        // 3. Products
        const products = await q('SELECT ID, barcode, name, category_id FROM products WHERE shop_id = ?', [SHOP_ID])
        const byId = new Map(products.map(p => [p.ID, p]))
        const byBarcode = new Map(products.filter(p => p.barcode).map(p => [p.barcode, p]))
        const byName = new Map(products.map(p => [p.name.trim().toLowerCase(), p]))

        const counts = {}
        let set = 0, alreadySet = 0
        const notFound = []
        for( const m of mapping ) {
            const p = byId.get(m.id) || (m.barcode && byBarcode.get(m.barcode)) || byName.get(m.name.trim().toLowerCase())
            if( !p ) { notFound.push(m.name); continue }
            if( p.category_id != null ) { alreadySet++; continue }
            await q('UPDATE products SET category_id = ? WHERE ID = ? AND category_id IS NULL', [cats.get(m.category), p.ID])
            counts[m.category] = (counts[m.category] || 0) + 1
            set++
        }

        console.log(`- products categorized: ${set}`)
        for( const [name, n] of Object.entries(counts).sort() ) console.log(`    ${name}: ${n}`)
        console.log(`- already had a category (left alone): ${alreadySet}`)
        if( notFound.length ) {
            console.log(`- not found in this database (skipped): ${notFound.length}`)
            notFound.slice(0, 20).forEach(n => console.log(`    ${n}`))
            if( notFound.length > 20 ) console.log(`    ...and ${notFound.length - 20} more`)
        }
        const left = (await q('SELECT COUNT(*) AS n FROM products WHERE shop_id = ? AND category_id IS NULL', [SHOP_ID]))[0].n
        console.log(`- products in this shop still without a category: ${left}`)

        if( APPLY ) { await db.commit(); console.log('Done') }
        else { await db.rollback(); console.log('Dry run finished, nothing changed') }
    } catch( e ) {
        await db.rollback()
        throw e
    } finally {
        await db.end()
    }
}

main().catch(e => { console.error(e.message || e); process.exit(1) })
