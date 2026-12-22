# certs

`rds-global-bundle.pem` is the AWS RDS global CA bundle, downloaded from
https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem (listed on
https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/UsingWithRDS.SSL.html). It is committed, not
fetched at build time, so a deploy never pulls an unpinned file.

`src/db/client.ts` reads it at load when deployed and hands it to pg as the only trusted CA.
`tests/unit/db/rds-ca-bundle.test.ts` pins its SHA-256 and checks that every certificate parses and
none expires within 12 months. To refresh it, download the file again, replace it, and update the
hash in that test in the same commit.
