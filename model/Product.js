const ProductModel = require("../core/productModel")

class Product extends ProductModel {
    _table = "products"
    _primary_key = "ID"
    _columns = ['ID', 'shop_id', 'barcode', 'name', 'description', 'calories', 'image', 'category_id', 'base_unit', 'allow_decimal', 'cost', 'archived', 'track_stock', 'stock', 'low_stock_threshold', 'pack_size', 'user_id', 'date_created']
}

module.exports = Product
