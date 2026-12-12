const crypto = require("crypto"),
    Model = require("./model"),
    {query} = require("./db"),
    ProductOption = require("../model/ProductOption"),
    ProductCategory = require("../model/ProductCategory"),
    ProductBrand = require("../model/ProductBrand"),
    ProductPrice = require("../model/ProductPrice"),
    {unitsForShop} = require("./units"),
    {modifiersForShop} = require("./modifiers")

class ProductModel extends Model {
    _table= "products"
    __productOptions = new ProductOption()
    __productCategories = new ProductCategory()
    __productBrands = new ProductBrand()
    __productPrices = new ProductPrice()

    async save () {
        // shop_id and user_id must be set by the caller from the request (req.shop.ID / req.user.ID)
        if( !this.shop_id || !this.user_id ) throw new Error("Product needs shop_id and user_id")
        // The ID is made here (same 40-char hex shape as the column default) so the new row can be read back
        // without a barcode: products without one (coffee, meals …) store NULL
        const ID = crypto.randomBytes(20).toString('hex')
        const inserted = await query(`INSERT INTO ${this._table} (ID, shop_id, barcode, name, category_id, user_id) VALUES (?, ?, ?, ?, ?, ?)`, [ID, this.shop_id, this.barcode || null, this.name, this.category_id || null, this.user_id])
        if( !inserted ) return false
        return await query(`SELECT * FROM ${this._table} WHERE ID=?`, [ID])
    }

    /**
     * Products of one shop, each with its selling units (default unit first).
     * Archived products are left out unless includeArchived is set (the register never shows them).
     */
    async getAll( shop_id, { includeArchived = false } = {} ) {
        if( !shop_id ) throw new Error("Product.getAll needs a shop_id")
        const
            products = await query(
                `SELECT * FROM ${this._table} WHERE shop_id=? ${includeArchived ? '' : 'AND archived=0'} ORDER BY name ASC`,
                [shop_id]
            ) || [],
            units = await unitsForShop(shop_id),
            modifiers = await modifiersForShop(shop_id)

        products.forEach(product => {
            product.units = units.get(product.ID) || []
            product.modifier_groups = modifiers.get(product.ID) || []
            product.cost = product.cost === null ? null : Number(product.cost)
            delete product.pack_size
        })

        return products
    }
}

module.exports = ProductModel