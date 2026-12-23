# Backup and restore

What to back up:

- **MongoDB:** every order, payment, stock record, customer, setting and audit entry.
- **The R2 private bucket:** customer designs and previews. These cannot be made again.

The public bucket only holds product photos, which can be uploaded again. Back it up too if that
would be a lot of work.

## MongoDB on Atlas

Use Atlas Cloud Backup: Cluster, Backup, turn on continuous backup (point-in-time) or scheduled
snapshots. Keep at least 7 daily and 4 weekly snapshots. The free M0 tier has no Cloud Backup: use
the `mongodump` steps below on a schedule.

## MongoDB with mongodump (any setup)

`mongodump` and `mongorestore` are the MongoDB Database Tools. They are also inside the official
`mongo` Docker image.

### Back up

The examples call the shop database `pimp`: use the name in your `MONGODB_URI`.

```sh
# The whole shop database as one compressed file. --oplog gives one consistent point in time
# (it needs a backup user that can read the oplog, and backs up the whole server, not one database).
mongodump --uri="$BACKUP_MONGODB_URI" --gzip --oplog --archive="pmt-$(date -u +%Y%m%dT%H%MZ).archive.gz"

# Without access to the oplog, for one database:
mongodump --uri="$BACKUP_MONGODB_URI" --db=pimp --gzip --archive="pmt-$(date -u +%Y%m%dT%H%MZ).archive.gz"
```

- Use a separate backup user with the built-in `backup` role, not the app's user.
- Copy each archive off the server, for example to a separate R2 bucket that the app cannot write
  to. Keep 7 daily and 4 weekly copies.
- Run it from cron or your platform's scheduler, for example every night at 02:00 Dar es Salaam time.

### Restore

Always restore into a **new database** first and check it. Only then point the app at it, or
restore over the live database.

```sh
# 1. Restore into a test database (the live one is not touched).
mongorestore --uri="$RESTORE_MONGODB_URI" --gzip --archive=pmt-20270101T2300Z.archive.gz \
  --nsFrom='pimp.*' --nsTo='pimp_restore.*'

# 2. Check it: the counts and the latest order look right.
mongosh "$RESTORE_MONGODB_URI/pimp_restore" --eval '
  db.getCollectionNames().sort().forEach(c => print(c, db[c].countDocuments()));
  printjson(db.orders.find({}, { number: 1, total: 1, createdAt: 1 }).sort({ createdAt: -1 }).limit(1).toArray());'

# 3a. Point the app at pimp_restore (change MONGODB_URI and restart), or
# 3b. replace the live database: stop the app first, then
mongorestore --uri="$RESTORE_MONGODB_URI" --gzip --archive=pmt-20270101T2300Z.archive.gz --nsInclude='pimp.*' --drop
```

`--drop` drops each collection before restoring it. Indexes, including the unique ones the app
relies on (order numbers, payment event ids, SKUs, discount codes), are restored with the data.

After a restore:

- Holds that expired while the app was off are released by the expiry job within a minute.
- Payments still pending are checked again with the gateway by the payment job.

### Tested

This was tested on 2026-12-23 against MongoDB 8.0 with Database Tools 100.20.1, in the Docker
Compose `mongo` container:

1. Seeded a scratch database: 250 orders, 40 variants, 1 audit entry, a unique index.
2. Ran `mongodump --gzip --archive`.
3. Dropped the database.
4. Ran `mongorestore --gzip --archive --drop`.

Result: all 291 documents came back, the unique index was restored, and the sum of order totals was
the same before and after (6 281 125). A restore under a new name (`--nsFrom` / `--nsTo`) also
worked. Run the same drill on a real backup before launch and then every few months.

## R2 private bucket

R2 has no automatic snapshots. Copy the private bucket on a schedule with `rclone` (an S3-compatible
copy tool) into a second bucket that the app's token cannot write to:

```sh
rclone sync r2:pmt-private r2-backup:pmt-private-backup --s3-no-check-bucket
```

To restore, copy the files back with the same keys (`rclone copy r2-backup:pmt-private-backup r2:pmt-private`).
The database stores each file's key, so the links work again as soon as the files are back.
