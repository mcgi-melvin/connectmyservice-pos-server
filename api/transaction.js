const Transaction = require("../model/Transaction")
const {query, withRetry} = require("../core/db")
const {createSale} = require("../core/sales")
const {lowStockToShop} = require("../core/notifications")
const {resolveLine, money} = require("../core/units")
const {withModifiers} = require("../core/modifiers")
const {verifyAuth} = require("../middleware/user")
const {resolveShop} = require("../middleware/shop")
const {registerProfile} = require("../core/shopTypes")
const {validateDiscount, saleTotals} = require("../core/discounts")
const {loyaltyForShop, earnStamp, touch, availableRewards} = require("../core/customers")

const MAX_ITEMS = 500

/** MySQL returns JSON columns parsed; MariaDB as text */
const parseHolders = (value) => {
    if( typeof value === 'string' ) { try { value = JSON.parse(value) } catch (_) { value = null } }
    return Array.isArray(value) && value.length ? value : null
}
const MAX_QUANTITY = 100000

module.exports = [
    {
        method: "post",
        path: "/transaction",
        callback: async (req, res) => {
            const amount_paid = Number(req.body.amount_paid)
            if( !Number.isFinite(amount_paid) || amount_paid < 0 )
                return res.status(400).json({ message: "Invalid amount paid" })

            // urlencoded bodies turn arrays with >20 entries into objects, so accept both
            let products = req.body.products
            if( products && typeof products === 'object' && !Array.isArray(products) ) products = Object.values(products)
            if( !Array.isArray(products) || !products.length || products.length > MAX_ITEMS )
                return res.status(400).json({ message: "Invalid products" })

            /**
             * Build every item from the database (name and price), never from client-supplied values.
             * Validate all items before writing anything so a bad item doesn't leave a half-saved transaction.
             */
            const items = []
            for( let line of products ) {
                const { item, error, product, message } = await resolveLine(req.shop.ID, line, MAX_QUANTITY)
                if( error === 'modifiers' ) return res.status(400).json({ message })
                if( error ) return res.status(400).json({ message: {
                    product: "Product not found",
                    archived: `${product && product.name} is archived and can't be sold`,
                    unit: `That way of selling ${product && product.name} is no longer available. Reload products and try again.`,
                    quantity: Number(product && product.allow_decimal)
                        ? `Invalid quantity for ${product && product.name}`
                        : `${product && product.name} is sold in whole numbers only`,
                }[error] })
                items.push(item)
            }
            const subtotal = money(items.reduce((sum, i) => sum + i.price * i.quantity, 0))

            /**
             * Restaurants and cafés: how the order is served, the table, and the service charge (dine-in only).
             * Shops that don't serve customers this way ignore these fields.
             */
            const profile = registerProfile(req.shop)
            let order_type = null, table_no = null
            if( profile.orderTypes.length ) {
                order_type = profile.orderTypes.length === 1 ? profile.orderTypes[0] : req.body.order_type
                if( !profile.orderTypes.includes(order_type) )
                    return res.status(400).json({ message: "Choose dine-in, takeout or delivery" })
                if( order_type === 'dine_in' && req.body.table_no !== undefined && req.body.table_no !== null && String(req.body.table_no).trim() ) {
                    table_no = String(req.body.table_no).trim().replace(/\s+/g, ' ')
                    if( table_no.length > 20 ) return res.status(400).json({ message: "Table name is too long (max 20 characters)" })
                    if( profile.tables && !(/^\d+$/.test(table_no) && Number(table_no) >= 1 && Number(table_no) <= profile.tables) )
                        return res.status(400).json({ message: `Pick a table from 1 to ${profile.tables}` })
                }
            }
            // Senior citizen / PWD discount (see core/discounts.js)
            const groupMeal = profile.orderTypes.length > 0
            const discount = validateDiscount(req.body.discount_holders, req.body.party_size, groupMeal)
            if( discount.error ) return res.status(400).json({ message: discount.error })
            const {vat_exempt, discount: discount_amount, service_charge, total} = saleTotals({
                subtotal,
                holders: discount.holders,
                party_size: discount.party_size,
                vatRegistered: !!Number(req.shop.vat_registered),
                serviceChargeRate: order_type === 'dine_in' ? profile.serviceCharge : 0,
            })

            if( amount_paid + 1e-9 < total )
                return res.status(400).json({ message: "Amount paid is less than the total" })

            // Optional: the customer this sale is for (their history and stamp card)
            let customer = null
            if( req.body.customer_id !== undefined && req.body.customer_id !== null && req.body.customer_id !== '' ) {
                if( !/^\d{1,20}$/.test(String(req.body.customer_id)) ) return res.status(400).json({ message: "Customer not found" })
                customer = (await query(`SELECT ID FROM customers WHERE ID = ? AND shop_id = ?`, [req.body.customer_id, req.shop.ID]) || [])[0]
                if( !customer ) return res.status(400).json({ message: "That customer is no longer on your list. Pick them again." })
            }
            const loyalty = customer ? await loyaltyForShop(req.shop.ID) : null

            // One database transaction: receipt number, items, stock and the customer's stamp all save together or not at all
            let sale
            try {
                sale = await withRetry(async (q) => {
                    const sale = await createSale(q, { shop_id: req.shop.ID, user_id: req.user.ID, amount_paid, source: 'pos', items, order_type, table_no, service_charge,
                        discount_holders: discount.holders.length ? discount.holders : null, party_size: discount.party_size, vat_exempt, discount: discount_amount,
                        customer_id: customer ? customer.ID : null })
                    if( customer ) {
                        await touch(q, customer.ID)
                        sale.stamped = await earnStamp(q, loyalty, { shop_id: req.shop.ID, customer_id: customer.ID, amount: total, transaction_id: sale.ID, user_id: req.user.ID })
                    }
                    return sale
                })
            } catch (e) {
                console.error(e)
                return res.status(500).json({ message: "Transaction failed. Nothing was saved, please try again." })
            }
            lowStockToShop(req.shop.ID, sale.lowStock)

            const transaction = await new Transaction().get({ ID: sale.ID, shop_id: req.shop.ID })
            // The customer's stamp card after this sale, for the "sale complete" screen
            let customerResult = null
            if( customer ) {
                const c = (await query(`SELECT * FROM customers WHERE ID = ?`, [customer.ID]) || [])[0]
                if( c ) customerResult = { ID: String(c.ID), name: c.name, stamps: Number(c.stamps), stamped: sale.stamped || 0,
                    stamps_needed: loyalty.active ? loyalty.stamps_needed : null, stamp_reward: loyalty.stamp_reward || null, rewards: await availableRewards(c, loyalty) }
            }
            res.json({ message: "Transaction successful", transaction, customer: customerResult, low_stock: sale.lowStock.map(p => ({ name: p.name, stock: p.stock_after })) })
        },
        middlewares: [verifyAuth, resolveShop]
    },
    {
        method: "get",
        path: "/transactions",
        callback: async (req, res) => {
            const model = new Transaction()

            const transactions = await model.getAll({ shop_id: req.shop.ID }) || []

            for ( let transaction of transactions ) {
                Transaction.clean(transaction)
                transaction.items = (await model.__transactionItems.get({transaction_id: transaction.ID}, false) || []).map(withModifiers)
            }

            res.json( transactions )
        },
        middlewares: [verifyAuth, resolveShop]
    },
    {
        /**
         * Public receipt (shareable link). Only the secret token gives access; no internal IDs are returned.
         */
        method: "get",
        path: "/public/receipts/:token",
        callback: async (req, res) => {
            const token = req.params.token
            if( !/^[a-f0-9]{40}$/.test(token) ) return res.status(404).json({ message: "Receipt not found" })
            const tx = (await query(
                `SELECT t.ID, t.receipt_no, t.amount_paid, t.source, t.order_type, t.table_no, t.service_charge, t.discount_holders, t.party_size, t.vat_exempt, t.discount, t.date_created,
                        s.vat_registered, s.tin, s.logo AS shop_logo, s.accent AS shop_accent, s.name AS shop_name, s.address AS shop_address,
                        s.phone AS shop_phone, s.receipt_footer
                 FROM transactions t INNER JOIN shops s ON s.ID = t.shop_id WHERE t.public_token = ? LIMIT 1`,
                [token]
            ) || [])[0]
            if( !tx ) return res.status(404).json({ message: "Receipt not found" })
            const items = await query(`SELECT product_name, quantity, price, modifiers, note FROM transaction_items WHERE transaction_id = ?`, [tx.ID]) || []
            const {ID, ...receipt} = tx
            res.json({ ...receipt, amount_paid: Number(receipt.amount_paid), service_charge: Number(receipt.service_charge), vat_exempt: Number(receipt.vat_exempt), discount: Number(receipt.discount),
                discount_holders: parseHolders(receipt.discount_holders), items: items.map(i => ({ ...withModifiers(i), price: Number(i.price), quantity: Number(i.quantity) })) })
        }
    },
    {
        method: "get",
        path: "/transaction/:id",
        callback: async (req, res) => {
            const model = new Transaction()

            const transaction = await model.get({ ID: req.params.id, shop_id: req.shop.ID })

            if( !transaction ) return res.status(404).json({ message: "Transaction cannot be found" })

            res.json(transaction)
        },
        middlewares: [verifyAuth, resolveShop]
    }
]
