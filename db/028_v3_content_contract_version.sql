ALTER TABLE v3_content_revisions ADD COLUMN content_contract_version text NOT NULL DEFAULT '1.0' CHECK (content_contract_version IN ('1.0','1.1'));
