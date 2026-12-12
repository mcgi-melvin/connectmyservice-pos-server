/**
 * Add-on groups (size, sugar level, extra shot, toppings …). Owners and managers set them up;
 * any staff member can mark an option sold out or back in stock from the register.
 */
const {verifyAuth} = require("../middleware/user")
const {resolveShop, requireShopRole} = require("../middleware/shop")
const {query} = require("../core/db")
const {audit} = require("../core/audit")
const {listGroups, validateGroup, saveGroup, archiveGroup, setProductGroups} = require("../core/modifiers")
const Product = require("../model/Product")

const MANAGE = [verifyAuth, resolveShop, requireShopRole('owner', 'manager')]

module.exports = [
    {
        method: "get",
        path: "/modifiers",
        callback: async (req, res) => res.json(await listGroups(req.shop.ID)),
        middlewares: [verifyAuth, resolveShop]
    },
    {
        method: "post",
        path: "/modifiers",
        callback: async (req, res) => {
            const data = validateGroup(req.body)
            if( data.error ) return res.status(400).json({ message: data.error })
            const saved = await saveGroup(req.shop.ID, null, data)
            if( saved.error ) return res.status(saved.status || 400).json({ message: saved.error })
            audit(req, 'modifier.created', 'modifier', saved.ID, `Added add-on group ${data.name} (${data.options.map(o => o.name).join(', ')})`)
            res.status(201).json({ message: "Add-on group created", ID: saved.ID, groups: await listGroups(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        method: "put",
        path: "/modifiers/:id",
        callback: async (req, res) => {
            if( !/^\d{1,20}$/.test(req.params.id) ) return res.status(404).json({ message: "Add-on group not found" })
            const data = validateGroup(req.body)
            if( data.error ) return res.status(400).json({ message: data.error })
            const saved = await saveGroup(req.shop.ID, req.params.id, data)
            if( saved.error ) return res.status(saved.status || 400).json({ message: saved.error })
            audit(req, 'modifier.updated', 'modifier', saved.ID, `Edited add-on group ${data.name}`)
            res.json({ message: "Add-on group saved", groups: await listGroups(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        method: "delete",
        path: "/modifiers/:id",
        callback: async (req, res) => {
            if( !/^\d{1,20}$/.test(req.params.id) ) return res.status(404).json({ message: "Add-on group not found" })
            const group = await archiveGroup(req.shop.ID, req.params.id)
            if( !group ) return res.status(404).json({ message: "Add-on group not found" })
            audit(req, 'modifier.deleted', 'modifier', req.params.id, `Removed add-on group ${group.name}`)
            res.json({ message: "Add-on group removed", groups: await listGroups(req.shop.ID) })
        },
        middlewares: MANAGE
    },
    {
        /** Sold out / back in stock: { available: true|false }. Any staff member (e.g. the barista ran out of oat milk). */
        method: "put",
        path: "/modifier-options/:id/available",
        callback: async (req, res) => {
            if( !/^\d{1,20}$/.test(req.params.id) ) return res.status(404).json({ message: "Option not found" })
            const available = req.body.available === true || req.body.available === 1 || req.body.available === '1'
            const option = (await query(
                `SELECT o.ID, o.name FROM modifier_options o INNER JOIN modifier_groups g ON g.ID = o.group_id
                 WHERE o.ID = ? AND o.shop_id = ? AND o.archived = 0 AND g.archived = 0`,
                [req.params.id, req.shop.ID]
            ) || [])[0]
            if( !option ) return res.status(404).json({ message: "Option not found" })
            await query(`UPDATE modifier_options SET available = ? WHERE ID = ?`, [available ? 1 : 0, option.ID])
            audit(req, available ? 'modifier.available' : 'modifier.sold_out', 'modifier', option.ID, `${option.name} ${available ? 'back in stock' : 'marked sold out'}`)
            res.json({
                message: available ? `${option.name} is available again` : `${option.name} marked sold out`,
                groups: await listGroups(req.shop.ID),
                products: await new Product().getAll(req.shop.ID),
            })
        },
        middlewares: [verifyAuth, resolveShop]
    },
    {
        /** Which add-on groups a product offers, in order: { group_ids: [...] } */
        method: "put",
        path: "/product/:id/modifiers",
        callback: async (req, res) => {
            const product = (await query(`SELECT ID, name FROM products WHERE ID = ? AND shop_id = ?`, [req.params.id, req.shop.ID]) || [])[0]
            if( !product ) return res.status(404).json({ message: "Product not found" })
            const result = await setProductGroups(req.shop.ID, product.ID, req.body.group_ids)
            if( result.error ) return res.status(400).json({ message: result.error })
            res.json({ message: "Add-ons saved", products: await new Product().getAll(req.shop.ID) })
        },
        middlewares: MANAGE
    },
]
