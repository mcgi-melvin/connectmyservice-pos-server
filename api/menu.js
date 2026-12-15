/**
 * The online menu: the order of categories and products on the shop page,
 * the owner's Featured row, and products kept off the online shop (register only).
 * See install/migrate-phase21.js.
 */
const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query} = require("../core/db")
const {audit} = require("../core/audit")
const Product = require("../model/Product")

const MANAGE = [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]
const MAX_FEATURED = 24
const MAX_IDS = 5000

/** A list of IDs from the request, or null when it isn't one */
const readIds = (value, max = MAX_IDS) => {
    if( !Array.isArray(value) || value.length > max ) return null
    const ids = value.map(id => (typeof id === 'string' || typeof id === 'number' ? String(id) : '')).filter(Boolean)
    if( ids.length !== value.length || new Set(ids).size !== ids.length || ids.some(id => id.length > 45) ) return null
    return ids
}

/** "?, ?, ?" for a list (the database helper uses prepared statements, which don't expand arrays) */
const marks = (ids) => ids.map(() => '?').join(', ')

const loadMenu = async (shop_id) => {
    const shop = (await query(`SELECT menu_grouped FROM shops WHERE ID = ?`, [shop_id]) || [])[0] || {}
    const categories = (await query(
        `SELECT c.ID, c.name, c.sort,
                (SELECT COUNT(*) FROM products p WHERE p.category_id = c.ID AND p.archived = 0) AS product_count
         FROM product_categories c WHERE c.shop_id = ? ORDER BY c.sort ASC, c.name ASC`,
        [shop_id]
    ) || []).map(c => ({ ID: String(c.ID), name: c.name, sort: Number(c.sort), product_count: Number(c.product_count) }))

    // Sales on the last 30 days, for "Best sellers first"
    const sales = new Map(((await query(
        `SELECT i.product_id, COUNT(DISTINCT i.transaction_id) AS sales
         FROM transactions t INNER JOIN transaction_items i ON i.transaction_id = t.ID
         WHERE t.shop_id = ? AND t.date_created >= NOW() - INTERVAL 30 DAY
         GROUP BY i.product_id`,
        [shop_id]
    )) || []).map(row => [row.product_id, Number(row.sales)]))

    const products = (await new Product().getAll(shop_id)).map(p => ({
        ID: p.ID,
        name: p.name,
        image: p.image || null,
        category_id: p.category_id === null ? null : String(p.category_id),
        sort: Number(p.sort) || 0,
        featured_rank: p.featured_rank === null || p.featured_rank === undefined ? null : Number(p.featured_rank),
        online_hidden: !!Number(p.online_hidden),
        price: p.units[0] ? Number(p.units[0].price) : null,
        unit: p.units[0] ? p.units[0].name : null,
        sales: sales.get(p.ID) || 0,
    }))
    return { menu_grouped: shop.menu_grouped === undefined ? true : !!Number(shop.menu_grouped), categories, products }
}

module.exports = [
    {
        method: "get",
        path: "/menu",
        callback: async (req, res) => res.json(await loadMenu(req.shop.ID)),
        middlewares: MANAGE
    },
    {
        method: "put",
        path: "/menu/settings",
        callback: async (req, res) => {
            if( typeof req.body.menu_grouped !== 'boolean' ) return res.status(400).json({ message: "Choose how the menu is laid out" })
            const result = await query(`UPDATE shops SET menu_grouped = ? WHERE ID = ?`, [req.body.menu_grouped ? 1 : 0, req.shop.ID])
            if( !result ) return res.status(500).json({ message: "Could not save the menu layout" })
            audit(req, 'menu.updated', 'shop', req.shop.ID, req.body.menu_grouped ? 'Online shop: products grouped by category' : 'Online shop: one list of products')
            res.json({ message: "Saved", menu_grouped: req.body.menu_grouped })
        },
        middlewares: MANAGE
    },
    {
        // Categories in the order given (first = top of the shop page)
        method: "put",
        path: "/menu/categories/order",
        callback: async (req, res) => {
            const ids = readIds(req.body.ids, 1000)
            if( !ids || !ids.length ) return res.status(400).json({ message: "Send the categories in their new order" })
            const result = await query(`UPDATE product_categories SET sort = FIELD(ID, ${marks(ids)}) WHERE shop_id = ? AND ID IN (${marks(ids)})`, [...ids, req.shop.ID, ...ids])
            if( !result ) return res.status(500).json({ message: "Could not save the order" })
            audit(req, 'menu.updated', 'shop', req.shop.ID, 'Rearranged the online shop categories')
            res.json({ message: "Order saved" })
        },
        middlewares: MANAGE
    },
    {
        // Products of one category (or the uncategorised ones) in the order given
        method: "put",
        path: "/menu/products/order",
        callback: async (req, res) => {
            const ids = readIds(req.body.ids)
            if( !ids || !ids.length ) return res.status(400).json({ message: "Send the products in their new order" })
            const result = await query(`UPDATE products SET sort = FIELD(ID, ${marks(ids)}) WHERE shop_id = ? AND ID IN (${marks(ids)})`, [...ids, req.shop.ID, ...ids])
            if( !result ) return res.status(500).json({ message: "Could not save the order" })
            audit(req, 'menu.updated', 'shop', req.shop.ID, `Rearranged ${ids.length} product(s) on the online shop`)
            res.json({ message: "Order saved" })
        },
        middlewares: MANAGE
    },
    {
        // The Featured row: exactly these products, in this order (empty = none)
        method: "put",
        path: "/menu/featured",
        callback: async (req, res) => {
            const ids = readIds(req.body.ids, MAX_FEATURED)
            if( !ids ) return res.status(400).json({ message: `Feature up to ${MAX_FEATURED} products` })
            const cleared = await query(`UPDATE products SET featured_rank = NULL WHERE shop_id = ? AND featured_rank IS NOT NULL`, [req.shop.ID])
            if( !cleared ) return res.status(500).json({ message: "Could not save the featured products" })
            if( ids.length ) {
                const result = await query(`UPDATE products SET featured_rank = FIELD(ID, ${marks(ids)}) WHERE shop_id = ? AND archived = 0 AND online_hidden = 0 AND ID IN (${marks(ids)})`, [...ids, req.shop.ID, ...ids])
                if( !result ) return res.status(500).json({ message: "Could not save the featured products" })
            }
            audit(req, 'menu.updated', 'shop', req.shop.ID, ids.length ? `Featured ${ids.length} product(s) on the online shop` : 'Removed the featured products')
            res.json({ message: "Featured products saved" })
        },
        middlewares: MANAGE
    },
    {
        // Show or hide one product on the online shop (it stays on the register either way)
        method: "put",
        path: "/menu/products/:id",
        callback: async (req, res) => {
            if( typeof req.body.online_hidden !== 'boolean' ) return res.status(400).json({ message: "Say whether the product is shown online" })
            const product = (await query(`SELECT name FROM products WHERE ID = ? AND shop_id = ?`, [req.params.id, req.shop.ID]) || [])[0]
            if( !product ) return res.status(404).json({ message: "Product not found" })
            // A hidden product can't stay in the Featured row
            const result = await query(
                `UPDATE products SET online_hidden = ?${req.body.online_hidden ? ', featured_rank = NULL' : ''} WHERE ID = ? AND shop_id = ?`,
                [req.body.online_hidden ? 1 : 0, req.params.id, req.shop.ID]
            )
            if( !result ) return res.status(500).json({ message: "Could not save the product" })
            audit(req, 'product.updated', 'product', req.params.id, `${req.body.online_hidden ? 'Hid' : 'Showed'} ${product.name} on the online shop`)
            res.json({ message: req.body.online_hidden ? "Hidden from the online shop" : "Shown on the online shop" })
        },
        middlewares: MANAGE
    }
]
