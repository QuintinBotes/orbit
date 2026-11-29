section: Fixes
A check that writes during the current millisecond counts as active. Filesystem timestamps with finer precision could cause the watchdog to abandon a printing check. (#286)
