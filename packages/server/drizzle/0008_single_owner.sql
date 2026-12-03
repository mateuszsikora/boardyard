-- One owner account at most (docs/spec.md, "First run"; plan KTD13). The before-create hook in
-- src/auth/first-run.ts refuses a second account with a clear error; this trigger makes the rule atomic, so two
-- first-run requests at the same moment, or any other writer, can never create a second user.
CREATE TRIGGER `user_single_owner` BEFORE INSERT ON `user`
WHEN (SELECT count(*) FROM `user`) > 0
BEGIN
	SELECT RAISE(ABORT, 'boardyard: the owner account already exists');
END;
