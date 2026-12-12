const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query} = require("../core/db")
const {audit} = require("../core/audit")

const MANAGE = [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]

const readCategory = (body = {}) => {
    const name = typeof body.name === 'string' ? body.name.trim().replace(/\s+/g, ' ') : ''
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    if( !name || name.length > 45 ) return { error: "Category name is required (max 45 characters)" }
    if( description.length > 500 ) return { error: "Description is too long (max 500 characters)" }
    return { name, description: description || null }
}

/** Categories of a shop with how many active products use each */
const listCategories = async (shop_id) => await query(
    `SELECT c.ID, c.name, c.description, c.date_created,
            (SELECT COUNT(*) FROM products p WHERE p.category_id = c.ID AND p.archived = 0) AS product_count
     FROM product_categories c WHERE c.shop_id = ? ORDER BY c.name ASC`,
    [shop_id]
) || []

const nameTaken = async (shop_id, name, exceptId = null) => {
    const rows = await query(`SELECT ID FROM product_categories WHERE shop_id = ? AND LOWER(name) = LOWER(?)`, [shop_id, name]) || []
    return rows.some(row => String(row.ID) !== String(exceptId))
}

module.exports = [
    {
        method: "get",
        path: "/categories",
        callback: async (req, res) => res.json(await listCategories(req.shop.ID)),
        middlewares: [verifyAuth, resolveShop]
    },
    {
        method: "post",
        path: "/categories",
        callback: async (req, res) => {
            const data = readCategory(req.body)
            if( data.error ) return res.status(400).json({ message: data.error })
            if( await nameTaken(req.shop.ID, data.name) ) return res.status(400).json({ message: "A category with this name already exists" })

            const result = await query(`INSERT INTO product_categories (shop_id, name, description) VALUES (?, ?, ?)`, [req.shop.ID, data.name, data.description])
            if( !result ) return res.status(500).json({ message: "Could not create the category" })
            audit(req, 'category.created', 'category', null, `Added category ${data.name}`)
            res.status(201).json({ message: "Category created", categories: await listCategories(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        method: "put",
        path: "/categories/:id",
        callback: async (req, res) => {
            const data = readCategory(req.body)
            if( data.error ) return res.status(400).json({ message: data.error })
            if( await nameTaken(req.shop.ID, data.name, req.params.id) ) return res.status(400).json({ message: "A category with this name already exists" })

            const result = await query(`UPDATE product_categories SET name = ?, description = ? WHERE ID = ? AND shop_id = ?`, [data.name, data.description, req.params.id, req.shop.ID])
            if( !result ) return res.status(500).json({ message: "Could not save the category" })
            if( !result.affectedRows ) return res.status(404).json({ message: "Category not found" })
            audit(req, 'category.updated', 'category', req.params.id, `Edited category ${data.name}`)
            res.json({ message: "Category saved", categories: await listCategories(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        method: "delete",
        path: "/categories/:id",
        callback: async (req, res) => {
            // Products in the category stay; they just become uncategorised
            await query(`UPDATE products SET category_id = NULL WHERE category_id = ? AND shop_id = ?`, [req.params.id, req.shop.ID])
            const old = (await query(`SELECT name FROM product_categories WHERE ID = ? AND shop_id = ?`, [req.params.id, req.shop.ID]) || [])[0]
            const result = await query(`DELETE FROM product_categories WHERE ID = ? AND shop_id = ?`, [req.params.id, req.shop.ID])
            if( !result ) return res.status(500).json({ message: "Could not delete the category" })
            if( !result.affectedRows ) return res.status(404).json({ message: "Category not found" })
            if( old ) audit(req, 'category.deleted', 'category', req.params.id, `Deleted category ${old.name}`)
            res.json({ message: "Category deleted", categories: await listCategories(req.shop.ID) })
        },
        middlewares: MANAGE
    }
]
