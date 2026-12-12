const {verifyAuth} = require("../middleware/user")
const {resolveShop} = require("../middleware/shop")
const Product = require("../model/Product")
const {query} = require("../core/db")

module.exports = [
    {
        method: "get",
        path: "/store/get/data",
        callback: async ( req, res ) => {
            const modelProducts = new Product()

            const
                products = await modelProducts.getAll(req.shop.ID),
                categories = await modelProducts.__productCategories.getAll({ shop_id: req.shop.ID }) || []

            /**
             * Best sellers of the last 30 days for the register's quick row: counted by how many sales
             * they were on (not quantity, so items sold by weight don't crowd out the rest).
             */
            const top = await query(
                `SELECT i.product_id, COUNT(DISTINCT i.transaction_id) AS sales
                 FROM transactions t INNER JOIN transaction_items i ON i.transaction_id = t.ID
                 WHERE t.shop_id = ? AND t.date_created >= NOW() - INTERVAL 30 DAY
                 GROUP BY i.product_id ORDER BY sales DESC LIMIT 12`,
                [req.shop.ID]
            ) || []

            res.json({
                shop: req.shop,
                categories: categories,
                products: products,
                top_sellers: top.map(row => row.product_id)
            })
        },
        middlewares: [verifyAuth, resolveShop]
    }
]
