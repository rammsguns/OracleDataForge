/** Worksheet client commands are adapted before reaching the authenticated API. */
import { api as transportApi } from './apiBase';
import { prepareWorksheetSql } from './worksheetSql';

export * from './apiBase';

export const api = {
  ...transportApi,
  query: (id: string, sql: string, confirm = false, transactionId?: string, closeTransaction = false) =>
    transportApi.query(id, prepareWorksheetSql(sql), confirm, transactionId, closeTransaction),
};
