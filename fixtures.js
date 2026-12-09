'use strict';
/**
 * MOCK data only. These shapes follow public SDK models for aliexpress.ds.product.get
 * but are hand-written; they are NOT captured from a real AliExpress response.
 */
const mockProductGet = {
  ae_item_base_info_dto: {
    product_id: 1005006123456,
    subject: 'HOT SALE 2024 Free Shipping Wireless Bluetooth Headphones &amp; Earbuds Headphones Headphones NEW',
    currency_code: 'GBP',
    category_id: 63705,
    avg_evaluation_rating: '4.8',
    evaluation_count: 321,
    detail: '<div><script>alert(1)</script><p>Lightweight over-ear headphones with a 20 hour battery.</p><p>Visit https://shop.example.com or email seller@example.com or call +86 138 0013 8000 now!</p><p>FREE SHIPPING WORLDWIDE contact us on whatsapp</p><p>Supports Bluetooth 5.0 pairing with phones &amp; tablets.</p></div>'
  },
  ae_multimedia_info_dto: {
    image_urls: 'http://ae01.alicdn.com/kf/a1.jpg;//ae01.alicdn.com/kf/a2.jpg;not a url;https://ae01.alicdn.com/kf/a3.jpg;https://ae01.alicdn.com/kf/a4.jpg;https://ae01.alicdn.com/kf/a5.jpg;https://ae01.alicdn.com/kf/a6.jpg;https://ae01.alicdn.com/kf/a1.jpg'
  },
  ae_item_properties: {
    ae_item_property: [
      { attr_name: 'Brand Name', attr_value: 'None' },
      { attr_name: 'Battery Life', attr_value: '20', attr_value_unit: 'hours' },
      { attr_name: 'Connectivity', attr_value: 'Bluetooth 5.0' }
    ]
  },
  ae_item_sku_info_dtos: {
    ae_item_sku_info_d_t_o: [
      {
        sku_id: '12000030001', offer_sale_price: '10.00', sku_price: '12.00', sku_available_stock: 20, currency_code: 'GBP',
        ae_sku_property_dtos: { ae_sku_property_d_t_o: [
          { sku_property_name: 'Color', property_value_definition_name: 'Black' },
          { sku_property_name: 'Size', property_value_definition_name: 'Large' }] }
      },
      {
        sku_id: '12000030002', offer_sale_price: '11.50', sku_available_stock: 0, currency_code: 'GBP',
        ae_sku_property_dtos: [{ sku_property_name: 'Color', property_value_definition_name: 'White' }, { sku_property_name: 'Size', property_value_definition_name: 'Large' }]
      },
      { sku_id: '12000030003', offer_sale_price: 'oops', sku_available_stock: 5, currency_code: 'GBP' }
    ]
  },
  package_info_dto: { gross_weight: '0.35' },
  logistics_info_dto: { delivery_time: 12, ship_to_country: 'GB' }
};

const mockNoSku = {
  ae_item_base_info_dto: { product_id: 1005009999999, subject: 'Simple Desk Lamp', currency_code: 'GBP' },
  ae_multimedia_info_dto: { image_urls: 'https://ae01.alicdn.com/kf/lamp.jpg' }
};

const mockUsdProduct = {
  ae_item_base_info_dto: { product_id: 1005008888888, subject: 'USD Priced Thing', currency_code: 'USD' },
  ae_multimedia_info_dto: { image_urls: 'https://ae01.alicdn.com/kf/u.jpg' },
  ae_item_sku_info_dtos: [{ sku_id: '1', offer_sale_price: '5.00', sku_available_stock: 3, currency_code: 'USD' }]
};

// Shape corroborated from a third-party logged response (data.products.selection_search_product). Values are invented.
const mockSearchBody = {
  data: {
    products: { selection_search_product: [
      { itemId: '1005006123456', title: 'Headphones', itemMainPic: '//ae01.alicdn.com/kf/a1.jpg', targetSalePrice: '10.00', targetOriginalPrice: '14.00', salePrice: '12.50', itemUrl: '//www.aliexpress.com/item/1005006123456.html', evaluateRate: '96.0', orders: '500+', score: '4.8', originMinPrice: { currencyCode: 'GBP' } },
      { itemId: '1005009999999', title: 'Lamp', itemMainPic: 'https://ae01.alicdn.com/kf/lamp.jpg', salePrice: '7.20' }
    ] },
    totalCount: 2, pageIndex: 1, pageSize: 20
  }
};

module.exports = { mockProductGet, mockNoSku, mockUsdProduct, mockSearchBody };
