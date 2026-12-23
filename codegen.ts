import type { CodegenConfig } from '@graphql-codegen/cli';

const config: CodegenConfig = {
  schema: [
    'src/graphql/base.graphql',
    'src/modules/**/schema.graphql',
    'src/modules/**/dev.graphql',
  ],
  generates: {
    'src/graphql/generated/resolvers-types.ts': {
      plugins: ['typescript', 'typescript-resolvers'],
      config: {
        contextType: '../context.js#GraphQLContext',
        useTypeImports: true,
        useIndexSignature: true,
        enumsAsTypes: true,
        scalars: { DateTime: 'Date', JSONObject: 'Record<string, unknown>' },
        mappers: {
          Staff: '../../modules/staff/model.js#StaffRecord',
          AuditEntry: '../../modules/audit/model.js#AuditEntryRecord',
          ShopSettings: '../../modules/settings/model.js#ShopSettingsRecord',
          ShopInfo: '../../modules/settings/model.js#ShopSettingsRecord',
          ImageUpload: '../../modules/uploads/model.js#UploadRecord',
          DesignUpload: '../../modules/uploads/model.js#UploadRecord',
          Category: '../../modules/catalogue/model.js#CategoryRecord',
          Product: '../../modules/catalogue/model.js#ProductRecord',
          CatalogueProduct: '../../modules/catalogue/model.js#ProductRecord',
          ProductColour: '../../modules/catalogue/model.js#ProductColourRecord',
          ProductPhoto: '../../modules/catalogue/model.js#ProductPhotoRecord',
          ProductVariant: '../../modules/catalogue/model.js#VariantView',
          CatalogueVariant: '../../modules/catalogue/model.js#VariantView',
          StockMovement: '../../modules/stock/model.js#StockMovementRecord',
          Customer: '../../modules/customers/model.js#CustomerRecord',
          DevPhoneConfirmation: '../../modules/customers/model.js#PhoneConfirmationRecord',
          DevSms: '../../providers/sms/console.js#SentSms',
          DeliveryZone: '../../modules/delivery/model.js#DeliveryZoneRecord',
          DeliveryOptions: '../../modules/delivery/service.js#DeliveryOptionsView',
          DeliveryQuote: '../../modules/delivery/service.js#DeliveryQuote as DeliveryQuoteResult',
          CartQuote: '../../modules/cart/service.js#CartQuote as CartQuoteResult',
          CartLine: '../../modules/cart/service.js#CartQuoteLine',
          CartIssue: '../../modules/cart/service.js#CartIssue as CartIssueResult',
          Order: '../../modules/orders/model.js#OrderRecord',
          PublicOrder: '../../modules/orders/model.js#OrderRecord',
          OrderLine: '../../modules/orders/model.js#OrderLineRecord',
          PublicOrderLine: '../../modules/orders/model.js#OrderLineRecord',
          OrderDelivery: '../../modules/orders/model.js#OrderDeliveryRecord',
          PlacedOrder: '../../modules/orders/service.js#PlacedOrder as PlacedOrderResult',
          Payment: '../../modules/payments/model.js#PaymentRecord',
        },
      },
    },
  },
};

export default config;
