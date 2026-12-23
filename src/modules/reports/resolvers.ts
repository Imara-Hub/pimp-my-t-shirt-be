import { languageOf } from '../../shared/localized.js';
import type { Resolvers } from '../../graphql/generated/resolvers-types.js';
import * as reports from './service.js';

const period = (p: reports.Period) => ({
  from: p.from,
  to: p.to,
  startsAt: p.start,
  endsAt: p.end,
});

export const reportsResolvers: Resolvers = {
  Query: {
    salesReport: async (_p, args) => {
      const r = await reports.salesReport(args.period, args.groupBy);
      return { ...r, period: period(r.period) };
    },
    itemSalesReport: async (_p, args) => {
      const r = await reports.itemSalesReport(args.period, args.groupBy, args.first);
      return { ...r, period: period(r.period) };
    },
    liveSessionReport: (_p, args) => reports.liveSessionReport(args.period),
    stockValueReport: () => reports.stockValueReport(),
    reportCsv: async (_p, args) => ({
      ...(await reports.reportCsv({
        report: args.report,
        from: args.period?.from,
        to: args.period?.to,
        language: languageOf(args.language),
      })),
      contentType: 'text/csv; charset=utf-8',
    }),
  },
  ItemSalesRow: {
    product: (r, _a, ctx) =>
      r.productId ? ctx.loaders.productById.load(r.productId.toHexString()) : null,
  },
  StockValueRow: {
    product: (r, _a, ctx) => ctx.loaders.productById.load(r.productId.toHexString()),
  },
};
