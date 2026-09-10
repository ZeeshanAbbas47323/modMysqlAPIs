-- Shopper's display name, carried in on the handoff token.
--
-- Printed on the identification strip above every exported sheet, so a
-- fulfilment desk can match a piece of film to an order without opening the
-- file. Nullable: guest checkout and standalone builds have no name, and the
-- strip simply omits it.
ALTER TABLE gang_sheet_sessions
  ADD COLUMN external_customer_name VARCHAR(191) NULL AFTER external_customer_id;
