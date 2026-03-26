#!/usr/bin/env perl
use strict;
use warnings;
use Socket qw(SOL_SOCKET SO_PEERCRED);

open(my $socket_fh, "<&=3") or die "failed to dup peer socket fd 3: $!";
my $raw = getsockopt($socket_fh, SOL_SOCKET, SO_PEERCRED);
defined $raw or die "failed to read SO_PEERCRED";

my ($pid, $uid, $gid) = unpack("iii", $raw);
print "{\"pid\":$pid,\"uid\":$uid,\"gid\":$gid}\n";
