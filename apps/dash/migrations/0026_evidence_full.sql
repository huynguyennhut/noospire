-- Evidence with personal data readable (secrets still masked), encrypted with DATA_KEY. Only for reports an owner or
-- administrator explicitly asks to see with real data; NULL = nothing was masked, or recorded before this existed.
ALTER TABLE finding_evidence ADD COLUMN data_full TEXT;
