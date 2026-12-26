//! Room core checks with a controlled clock: capacity settings and quotas, idempotent
//! retries, parked poll replacement, bounded retention, reconnect gaps, file expiry, room
//! cleanup, the chunk memory budget, the reader window, chunk sharing and checksum events.

use bytes::Bytes;
use private_square::failure::Failure;
use private_square::ids;
use private_square::relay::{
    CHUNK, CHUNK_OVERHEAD, DIGEST_LIMIT, Delivery, Demand, FILE_GRACE, Features, Joined, Limits, MESSAGE_LIMIT,
    RECIPIENT_BYTES, Relay, SESSION_TTL,
};
use std::collections::HashMap;
use std::future::Future;
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::Duration;
use tokio::time::timeout;

fn fails<T>(status: u16, result: Result<T, Failure>) {
    match result {
        Err(failure) => assert_eq!(failure.status, status, "{failure}"),
        Ok(_) => panic!("Expected failure {status}"),
    }
}

fn enter(relay: &Relay, room: &str, proof: &str, create: bool, principal: &str) -> Result<Joined, Failure> {
    relay.enter(room, proof, create, principal, "raw", None)
}

fn controlled() -> (Arc<AtomicI64>, Arc<Relay>) {
    limited(Limits::default())
}

fn limited(limits: Limits) -> (Arc<AtomicI64>, Arc<Relay>) {
    let clock = Arc::new(AtomicI64::new(1000));
    let source = clock.clone();
    (clock, Arc::new(Relay::with_clock(limits, Arc::new(move || source.load(Ordering::SeqCst)))))
}

fn small_limits() -> Limits {
    Limits { max_rooms: 8, max_participants: 256, max_room_members: 32, max_created_rooms: 2, ..Limits::default() }
}

#[test]
fn capacity() {
    let (_, relay) = limited(small_limits());
    let proof = ids::session();
    for r in 0..8 {
        let (room, owner) = (format!("room{r}"), format!("owner{}", r / 2));
        enter(&relay, &room, &proof, true, &owner).unwrap();
        for _ in 1..32 {
            enter(&relay, &room, &proof, false, "guest").unwrap();
        }
        if r == 1 {
            fails(429, enter(&relay, "extra", &proof, true, &owner));
        }
    }
    fails(429, enter(&relay, "full", &proof, true, "fresh"));
    fails(404, enter(&relay, "full", &proof, false, "fresh"));
    fails(429, enter(&relay, "room0", &proof, false, "guest"));
    assert_eq!(relay.counts(), (8, 256));

    let (_, small) = limited(small_limits());
    let first = enter(&small, "a", &proof, true, "owner").unwrap();
    enter(&small, "a", &proof, false, "guest").unwrap();
    enter(&small, "b", &proof, true, "owner").unwrap();
    small.leave("a", &first.token).unwrap();
    fails(429, enter(&small, "c", &proof, true, "owner"));
    enter(&small, "c", &proof, true, "guest").unwrap();

    // The relay-wide participant limit counts members of every room and frees on leave.
    let (_, few) = limited(Limits { max_participants: 3, ..small_limits() });
    let first = enter(&few, "a", &proof, true, "one").unwrap();
    enter(&few, "a", &proof, false, "guest").unwrap();
    enter(&few, "b", &proof, true, "two").unwrap();
    fails(429, enter(&few, "a", &proof, false, "guest"));
    fails(429, enter(&few, "c", &proof, true, "three"));
    few.leave("a", &first.token).unwrap();
    enter(&few, "a", &proof, false, "guest").unwrap();
    assert_eq!(few.counts(), (2, 3));

    // A returning tab reuses its slot on a full relay, also when it changes transport.
    let (_, full) = limited(Limits { max_participants: 3, ..small_limits() });
    let tabs = [ids::session(), ids::session(), ids::session()];
    for (n, tab) in tabs.iter().enumerate() {
        full.enter_as("a", &proof, n == 0, "one", "raw", None, Some(tab), None).unwrap();
    }
    fails(429, full.enter_as("a", &proof, false, "one", "raw", None, Some(&ids::session()), None));
    let old = full.enter_as("a", &proof, false, "one", "raw", None, Some(&tabs[1]), None).unwrap();
    let key = client_key();
    full.enter_as("a", &proof, false, "one", "png", Some(&key), Some(&tabs[1]), None).unwrap();
    fails(410, full.authenticate("a", &old.token));
    assert_eq!(full.counts(), (1, 3));

    // The default limits are high.
    let (_, wide) = controlled();
    for n in 0..1000 {
        enter(&wide, &format!("room{}", n % 500), &proof, n < 500, &format!("owner{}", n / 2)).unwrap();
    }
    assert_eq!(wide.counts(), (500, 1000));
}

fn open(relay: &Relay, room: &str, proof: &str, principal: &str) -> Result<Joined, Failure> {
    relay.open_as(room, proof, principal, "raw", None, None, None)
}

#[test]
fn open_joins_an_open_room_or_creates_it() {
    let (clock, relay) = limited(small_limits());
    let (proof, other) = (ids::session(), ids::session());
    let first = open(&relay, "a", &proof, "owner").unwrap();
    assert!(first.created);
    let guest = open(&relay, "a", &proof, "guest").unwrap();
    assert!(!guest.created);
    match open(&relay, "a", &other, "guest") {
        Err(f) => assert_eq!((f.status, f.message), (403, "This room is open, but the secret does not match.")),
        Ok(_) => panic!("A wrong secret joined an open room"),
    }
    // The creation limit applies only when a room is created.
    assert!(open(&relay, "b", &proof, "owner").unwrap().created);
    fails(429, open(&relay, "c", &proof, "owner"));
    let again = open(&relay, "a", &proof, "owner").unwrap();
    assert!(!again.created);
    // A room whose last member left opens again with the same ID.
    for token in [&first.token, &guest.token, &again.token] {
        relay.leave("a", token).unwrap();
    }
    let reopened = open(&relay, "a", &proof, "guest").unwrap();
    assert!(reopened.created);
    // Members that expired make way for a new room, also with another secret.
    clock.fetch_add(SESSION_TTL + 1, Ordering::SeqCst);
    assert!(open(&relay, "a", &other, "third").unwrap().created);
    fails(403, open(&relay, "a", &proof, "third"));
    // The old create and join requests still work.
    assert!(enter(&relay, "d", &proof, true, "fourth").unwrap().created);
    assert!(!enter(&relay, "d", &proof, false, "fourth").unwrap().created);
}

#[test]
fn a_rooms_theme_is_set_only_when_it_is_created() {
    let (_, relay) = controlled();
    let proof = ids::session();
    let host = relay.enter_as("a", &proof, true, "host", "raw", None, None, Some("amber-84")).unwrap();
    let guest = relay.enter_as("a", &proof, false, "guest", "raw", None, None, Some("evergreen")).unwrap();
    let returning = relay.open_as("a", &proof, "guest", "raw", None, None, Some("case-file")).unwrap();
    for member in [host, guest, returning] {
        assert_eq!(member.theme.as_deref(), Some("amber-84"));
        relay.leave("a", &member.token).unwrap();
    }
    let reopened = relay.open_as("a", &proof, "guest", "raw", None, None, Some("case-file")).unwrap();
    assert!(reopened.created);
    assert_eq!(reopened.theme.as_deref(), Some("case-file"));
    let invalid = relay.open_as("b", &proof, "host", "raw", None, None, Some("invalid\"theme")).unwrap();
    assert_eq!(invalid.theme, None);
}

#[test]
fn join_never_creates_a_room() {
    let (clock, relay) = controlled();
    let proof = ids::session();
    fails(404, enter(&relay, "a", &proof, false, "guest"));
    assert_eq!(relay.counts(), (0, 0));
    enter(&relay, "a", &proof, true, "host").unwrap();
    fails(403, enter(&relay, "a", &ids::session(), false, "guest"));
    clock.fetch_add(SESSION_TTL, Ordering::SeqCst);
    fails(404, enter(&relay, "a", &proof, false, "guest"));
    assert_eq!(relay.counts(), (0, 0));
}

#[tokio::test]
async fn a_versioned_send_can_retry_after_its_event_is_evicted() {
    let (_, relay) = controlled();
    let proof = ids::session();
    let host = enter(&relay, "a", &proof, true, "host").unwrap();
    relay.negotiate("a", &host.token, 1, Features::ALL).unwrap();
    let id = ids::participant();
    let body = Bytes::from_static(b"caption");
    relay.message("a", &host.token, &id, body.clone()).unwrap();
    for _ in 0..130 {
        relay.message("a", &host.token, &ids::participant(), Bytes::from_static(b"later")).unwrap();
    }
    relay.message("a", &host.token, &id, body).unwrap();
    fails(409, relay.message("a", &host.token, &id, Bytes::from_static(b"changed")));
    let batch = relay.poll("a", &host.token, 131, -1, -1, 0).await.unwrap();
    assert_eq!(batch.text_count, Some(131));
    assert!(batch.events.is_empty());
    assert_eq!(batch.cursor, 131);
}

#[tokio::test]
async fn extending_an_offer_only_delivers_to_the_new_audience_once() {
    let (_, relay) = controlled();
    let proof = ids::session();
    let host = enter(&relay, "a", &proof, true, "host").unwrap();
    relay.negotiate("a", &host.token, 1, Features::ALL).unwrap();
    let first = enter(&relay, "a", &proof, false, "first").unwrap();
    let file = ids::participant();
    let body = Bytes::from_static(b"sealed-offer");
    relay.start_file("a", &host.token, &file, 1).unwrap();
    assert_eq!(relay.offer("a", &host.token, &file, body.clone()).unwrap(), Some(vec![first.member.clone()]));
    relay.put_digest("a", &host.token, &file, Bytes::from_static(b"sealed-digest")).unwrap();
    let second = enter(&relay, "a", &proof, false, "second").unwrap();
    relay.negotiate("a", &second.token, 1, Features::ALL).unwrap();
    fails(404, relay.file_info("a", &second.token, &file));
    fails(403, relay.share_again("a", &second.token, &file, "foreign"));
    assert_eq!(relay.share_again("a", &host.token, &file, "once").unwrap(), (1, 2));
    let third = enter(&relay, "a", &proof, false, "legacy").unwrap();
    assert_eq!(relay.share_again("a", &host.token, &file, "once").unwrap(), (1, 2));
    fails(404, relay.file_info("a", &third.token, &file));
    let new_events = relay.poll("a", &second.token, second.cursor, -1, -1, 0).await.unwrap();
    assert_eq!(new_events.events.iter().map(|e| e.kind).collect::<Vec<_>>(), ["file", "digest"]);
    let old_events = relay.poll("a", &first.token, first.cursor, -1, -1, 0).await.unwrap();
    assert_eq!(old_events.events.iter().map(|e| e.kind).collect::<Vec<_>>(), ["file", "digest"]);
    assert_eq!(old_events.cursor, new_events.cursor);
    assert_eq!(relay.share_again("a", &host.token, &file, "fresh").unwrap(), (1, 3));
    assert!(relay.file_info("a", &third.token, &file).is_ok());
    assert_eq!(relay.offer("a", &host.token, &file, body).unwrap(), Some(vec![first.member.clone()]));
    relay.receipt("a", &second.token, &file, "receipt", Bytes::from_static(b"sealed")).unwrap();
    relay.withdraw_file("a", &host.token, &file).unwrap();
    let legacy = relay.poll("a", &third.token, third.cursor, -1, -1, 0).await.unwrap();
    assert_eq!(legacy.events.iter().map(|e| e.kind).collect::<Vec<_>>(), ["file", "digest"]);
    let capable = relay.poll("a", &second.token, new_events.cursor, -1, -1, 0).await.unwrap();
    assert_eq!(capable.events.iter().map(|e| e.kind).collect::<Vec<_>>(), ["withdraw"]);
    assert_eq!(legacy.cursor, capable.cursor);
    fails(404, relay.share_again("a", &host.token, &file, "once"));
}

#[test]
fn share_result_survives_the_operation_cap_but_ends_with_the_offer() {
    let (clock, relay) = controlled();
    let host = enter(&relay, "a", &ids::session(), true, "host").unwrap();
    relay.negotiate("a", &host.token, 1, Features::ALL).unwrap();
    let file = ids::participant();
    relay.start_file("a", &host.token, &file, 1).unwrap();
    relay.offer("a", &host.token, &file, Bytes::from_static(b"sealed-offer")).unwrap();
    for i in 0..128 {
        assert_eq!(relay.share_again("a", &host.token, &file, &i.to_string()).unwrap(), (0, 0));
    }
    fails(429, relay.share_again("a", &host.token, &file, "new"));
    for _ in 0..(private_square::relay::FILE_TTL / (SESSION_TTL / 2) - 1) {
        clock.fetch_add(SESSION_TTL / 2, Ordering::SeqCst);
        relay.authenticate("a", &host.token).unwrap();
    }
    assert_eq!(relay.share_again("a", &host.token, &file, "0").unwrap(), (0, 0));
    clock.fetch_add(SESSION_TTL / 2, Ordering::SeqCst);
    fails(404, relay.share_again("a", &host.token, &file, "0"));
}

#[tokio::test]
async fn a_maximum_profile_roster_fits_and_is_omitted_for_reduced_capabilities() {
    let (_, relay) = limited(Limits { max_room_members: 1025, ..Limits::default() });
    let proof = ids::session();
    let mut first = None;
    for i in 0..1024 {
        let member = enter(&relay, "a", &proof, i == 0, &i.to_string()).unwrap();
        relay.negotiate("a", &member.token, 1, Features::ALL).unwrap();
        relay.profile("a", &member.token, Bytes::from(vec![42; 512])).unwrap();
        if i == 0 {
            first = Some(member);
        }
    }
    let late = enter(&relay, "a", &proof, false, "limited").unwrap();
    relay.negotiate("a", &late.token, 1, Features::declared("file-audience")).unwrap();
    fails(426, relay.profile("a", &late.token, Bytes::from_static(b"x")));
    let first = first.unwrap();
    let full = relay.poll("a", &first.token, 0, -1, -1, 0).await.unwrap();
    assert_eq!(full.profiles.as_ref().unwrap().len(), 1024);
    assert!(private_square::wire::batch_json(&full).len() < 1 << 20);
    let reduced = relay.poll("a", &late.token, 0, -1, -1, 0).await.unwrap();
    assert!(reduced.profiles.is_none());
    assert_eq!(reduced.members, full.members);
}

#[tokio::test]
async fn shutdown_wakes_a_parked_poll() {
    let (_, relay) = controlled();
    let relay = Arc::new(relay);
    let first = enter(&relay, "a", &ids::session(), true, "host").unwrap();
    let first_batch = relay.poll("a", &first.token, 0, -1, -1, 0).await.unwrap();
    let pending = {
        let relay = relay.clone();
        let token = first.token.clone();
        tokio::spawn(async move {
            relay.poll("a", &token, first_batch.cursor, first_batch.presence, first_batch.work, 20).await
        })
    };
    while !relay.parked("a", &first.token) {
        tokio::task::yield_now().await;
    }
    relay.stop();
    fails(503, tokio::time::timeout(Duration::from_secs(1), pending).await.unwrap().unwrap());
    assert!(!relay.parked("a", &first.token));
}

#[test]
fn settings() {
    let parse = |pairs: &[(&str, &str)]| {
        let values: HashMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        Limits::from_lookup(|name| values.get(name).cloned())
    };
    let defaults = parse(&[]).unwrap();
    assert_eq!(
        (defaults.max_rooms, defaults.max_participants, defaults.max_room_members, defaults.max_created_rooms),
        (10_000, 100_000, 1_024, 2)
    );
    assert_eq!(defaults.max_room_files, 1_024);
    assert_eq!(defaults.max_file_size, None);
    assert_eq!(defaults.file_size_limit(), (i32::MAX as i64 + 1) * CHUNK);
    let custom = parse(&[
        ("PS_MAX_ROOMS", "3"),
        ("PS_MAX_FILE_SIZE", "1048576"),
        ("PS_CHUNK_MEMORY_MIB", "64"),
        ("PS_CHUNK_WINDOW", "8"),
        ("PS_MAX_CREATED_ROOMS", ""),
    ])
    .unwrap();
    assert_eq!((custom.max_rooms, custom.max_created_rooms, custom.reader_window), (3, 2, 8));
    assert_eq!((custom.file_size_limit(), custom.chunk_memory), (1 << 20, 64 << 20));
    for bad in
        [("PS_MAX_ROOMS", "0"), ("PS_MAX_FILE_SIZE", "-1"), ("PS_CHUNK_WINDOW", "x"), ("PS_CHUNK_MEMORY_MIB", "2")]
    {
        assert!(parse(&[bad]).is_err(), "{bad:?}");
    }
}

async fn await_parked(relay: &Relay, rid: &str, token: &str) {
    timeout(Duration::from_secs(2), async {
        while !relay.parked(rid, token) {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("poll parked");
}

#[test]
fn demo_settings_and_overrides() {
    let parse = |pairs: &[(&str, &str)]| {
        Limits::from_lookup(|name| pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| (*value).into()))
    };
    let demo = parse(&[("PS_DEMO_MODE", "1"), ("PS_FILE_SHARING", ""), ("PS_MAX_ROOMS", "")]).unwrap();
    assert!(demo.demo_mode && !demo.file_sharing);
    assert_eq!((demo.max_room_members, demo.max_rooms, demo.max_created_rooms), (3, 20, 5));
    assert_eq!(
        (demo.room_lifetime_minutes, demo.max_room_messages, demo.max_created_rooms_per_hour),
        (Some(15), Some(30), Some(5))
    );
    assert_eq!(demo.max_message_bytes, 10 * 1024);
    let custom = parse(&[
        ("PS_DEMO_MODE", "1"),
        ("PS_MAX_ROOM_MEMBERS", "4"),
        ("PS_MAX_ROOMS", "22"),
        ("PS_MAX_CREATED_ROOMS", "6"),
        ("PS_ROOM_LIFETIME_MINUTES", "unlimited"),
        ("PS_MAX_ROOM_MESSAGES", "unlimited"),
        ("PS_MAX_CREATED_ROOMS_PER_HOUR", "unlimited"),
        ("PS_MAX_MESSAGE_BYTES", "1000"),
        ("PS_FILE_SHARING", "1"),
        ("PS_MAX_FILE_SIZE", "1234"),
    ])
    .unwrap();
    assert!(custom.demo_mode && custom.file_sharing);
    assert_eq!((custom.max_room_members, custom.max_rooms, custom.max_created_rooms), (4, 22, 6));
    assert_eq!(
        (custom.room_lifetime_minutes, custom.max_room_messages, custom.max_created_rooms_per_hour),
        (None, None, None)
    );
    assert_eq!((custom.max_message_bytes, custom.file_size_limit()), (1000, 1234));
    let normal = parse(&[("PS_DEMO_MODE", ""), ("PS_ROOM_LIFETIME_MINUTES", "15")]).unwrap();
    assert!(!normal.demo_mode && normal.file_sharing);
    assert_eq!(
        (normal.room_lifetime_minutes, normal.max_room_messages, normal.max_message_bytes),
        (Some(15), None, MESSAGE_LIMIT)
    );
    for (name, value) in [
        ("PS_DEMO_MODE", "true"),
        ("PS_FILE_SHARING", "yes"),
        ("PS_ROOM_LIFETIME_MINUTES", "-1"),
        ("PS_MAX_ROOM_MESSAGES", "0"),
        ("PS_MAX_CREATED_ROOMS_PER_HOUR", "1.5"),
        ("PS_MAX_MESSAGE_BYTES", "1048577"),
    ] {
        assert!(parse(&[(name, value)]).unwrap_err().contains(name));
    }
}

#[test]
fn rolling_creation_quota_counts_successes_and_releases_active_slots() {
    let (clock, relay) = limited(Limits {
        max_rooms: 2,
        max_created_rooms: 1,
        max_created_rooms_per_hour: Some(2),
        ..Limits::default()
    });
    let proof = ids::session();
    let host = enter(&relay, "first", &proof, true, "host").unwrap();
    let active = enter(&relay, "extra", &proof, true, "host").err().unwrap();
    assert_eq!(active.code, Some("creator_active_limit"));
    let other = enter(&relay, "other", &proof, true, "other").unwrap();
    let full = enter(&relay, "extra", &proof, true, "guest").err().unwrap();
    assert_eq!(full.code, Some("site_full"));
    let guest = relay.open_as("first", &proof, "host", "raw", None, None, None).unwrap();
    assert!(!guest.created);
    relay.leave("first", &guest.token).unwrap();
    relay.leave("first", &host.token).unwrap();
    clock.fetch_add(10_000, Ordering::SeqCst);
    fails(400, relay.enter("bad", &proof, true, "host", "png", None));
    let second = enter(&relay, "second", &proof, true, "host").unwrap();
    relay.leave("second", &second.token).unwrap();
    let refused = || enter(&relay, "third", &proof, true, "host").err().unwrap();
    assert_eq!(refused().code, Some("creator_hourly_limit"));
    assert_eq!(refused().retry_after, Some(3590));
    relay.leave("other", &other.token).unwrap();
    clock.store(3_600_999, Ordering::SeqCst);
    assert_eq!(refused().retry_after, Some(1));
    clock.store(3_601_000, Ordering::SeqCst);
    assert!(enter(&relay, "third", &proof, true, "host").unwrap().created);
}

#[test]
fn concurrent_creations_share_one_hourly_slot() {
    let (_, relay) = limited(Limits { max_created_rooms_per_hour: Some(1), ..Limits::default() });
    let proof = ids::session();
    let start = std::sync::Barrier::new(2);
    std::thread::scope(|scope| {
        let create = |id| {
            start.wait();
            enter(&relay, id, &proof, true, "host")
        };
        let other = scope.spawn(move || create("other"));
        let results = [create("first"), other.join().unwrap()];
        assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
        assert_eq!(results.into_iter().find_map(Result::err).unwrap().retry_after, Some(3600));
        assert_eq!(relay.counts(), (1, 1));
    });
}

#[tokio::test]
async fn timed_room_wakes_a_waiter_and_cannot_reopen_on_reconnect() {
    let (clock, relay) =
        limited(Limits { max_rooms: 1, max_created_rooms: 1, room_lifetime_minutes: Some(1), ..Limits::default() });
    let proof = ids::session();
    let peer = ids::session();
    let host = relay.enter_as("timed", &proof, true, "host", "raw", None, Some(&peer), None).unwrap();
    assert_eq!(host.lifetime_remaining_ms, Some(60_000));
    let reconnect = || relay.open_as("timed", &proof, "host", "raw", None, Some(&peer), None);
    clock.fetch_add(59_999, Ordering::SeqCst);
    let joined = reconnect().unwrap();
    assert_eq!(joined.lifetime_remaining_ms, Some(1));
    assert_eq!(joined.member, host.member);
    assert!(!joined.created);

    let batch = relay.poll("timed", &joined.token, 0, -1, -1, 0).await.unwrap();
    let poll = relay.poll("timed", &joined.token, batch.cursor, batch.presence, batch.work, 20);
    tokio::pin!(poll);
    let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
    assert!(poll.as_mut().poll(&mut cx).is_pending());
    clock.fetch_add(1, Ordering::SeqCst);
    // Creation reaps the expired room even before the periodic cleanup runs.
    let next = enter(&relay, "next", &proof, true, "host").unwrap();
    assert_eq!(timeout(Duration::from_secs(1), poll).await.unwrap().unwrap_err().code, Some("room_expired"));
    assert_eq!(reconnect().err().unwrap().code, Some("room_expired"));
    assert_eq!(relay.counts(), (1, 1));
    relay.leave("next", &next.token).unwrap();
    let reopened = enter(&relay, "timed", &proof, true, "host").unwrap();
    assert!(reopened.created);
    relay.leave("timed", &reopened.token).unwrap();
    assert_eq!(reconnect().err().unwrap().code, Some("room_not_open"));
}

#[tokio::test]
async fn final_message_is_counted_once_and_can_be_acknowledged_again() {
    let (clock, relay) = limited(Limits { max_room_messages: Some(30), max_message_bytes: 10240, ..Limits::default() });
    let proof = ids::session();
    let a = enter(&relay, "room", &proof, true, "host").unwrap();
    relay.negotiate("room", &a.token, 1, Features { profiles: true, ..Features::default() }).unwrap();
    relay.profile("room", &a.token, Bytes::from_static(b"profile")).unwrap();
    relay.start_file("room", &a.token, "file", 0).unwrap();
    relay.offer("room", &a.token, "file", Bytes::from_static(b"offer")).unwrap();
    let b = enter(&relay, "room", &proof, false, "guest").unwrap();
    assert_eq!(b.messages_remaining, Some(30));
    let body = Bytes::from(vec![0; 10240]);
    fails(413, relay.message("room", &a.token, "big", Bytes::from(vec![0; 10241])));
    for i in 0..29 {
        relay.message("room", &a.token, &format!("message{i}"), body.clone()).unwrap();
    }
    let start = std::sync::Barrier::new(2);
    let send = |token: &str, id| {
        start.wait();
        relay.message("room", token, id, body.clone())
    };
    let (first, second) = std::thread::scope(|scope| {
        let other = scope.spawn(|| send(&b.token, "second"));
        (send(&a.token, "first"), other.join().unwrap())
    });
    let (accepted, id, refused) = if first.is_ok() { (&a, "first", second) } else { (&b, "second", first) };
    assert_eq!(refused.unwrap_err().code, Some("message_quota_reached"));
    // A lost reply can be retried even after the event scrolls out of the relay buffer.
    for _ in 0..3 {
        clock.fetch_add(60_000, Ordering::SeqCst);
        relay.authenticate("room", &a.token).unwrap();
        relay.authenticate("room", &b.token).unwrap();
        relay.cleanup();
    }
    relay.message("room", &accepted.token, id, body).unwrap();
    let batch = relay.poll("room", &accepted.token, accepted.cursor, -1, -1, 0).await.unwrap();
    assert_eq!(batch.messages_remaining, Some(0));
    assert_eq!(batch.cursor, 31);
}

async fn replace_poll(relay: &Arc<Relay>, rid: &str, user: &Joined) {
    let batch = relay.poll(rid, &user.token, user.cursor, -1, -1, 0).await.unwrap();
    let start = || {
        let (relay, rid, token) = (relay.clone(), rid.to_owned(), user.token.clone());
        let (cursor, presence, work) = (user.cursor, batch.presence, batch.work);
        tokio::spawn(async move { relay.poll(&rid, &token, cursor, presence, work, 10).await })
    };
    let first = start();
    await_parked(relay, rid, &user.token).await;
    let second = start();
    timeout(Duration::from_secs(2), first).await.unwrap().unwrap().unwrap();
    await_parked(relay, rid, &user.token).await;
    relay.poll(rid, &user.token, user.cursor, batch.presence, batch.work, 0).await.unwrap();
    timeout(Duration::from_secs(2), second).await.unwrap().unwrap().unwrap();
}

fn keep_connected(relay: &Relay, clock: &AtomicI64, room: &str, sender: &str, recipient: &str, minutes: i64) {
    for _ in 0..minutes {
        clock.fetch_add(60_000, Ordering::SeqCst);
        relay.authenticate(room, sender).unwrap();
        relay.authenticate(room, recipient).unwrap();
        relay.cleanup();
    }
}

/// Requests chunk 0 as `reader`, serves it as `sender` and checks the delivered bytes.
async fn exchange(relay: &Arc<Relay>, rid: &str, sender: &str, reader: &str, file: &str) {
    let initial = relay.poll(rid, sender, 2, -1, -1, 0).await.unwrap();
    let read = {
        let (relay, rid, reader, file) = (relay.clone(), rid.to_owned(), reader.to_owned(), file.to_owned());
        tokio::spawn(async move { relay.chunk(&rid, &reader, &file, 0).await })
    };
    let request = relay.poll(rid, sender, 2, initial.presence, initial.work, 2).await.unwrap();
    assert!(request.demands.iter().any(|d| d.file == file && d.index == 0));
    let chunk = Bytes::from(vec![0u8; 1 + CHUNK_OVERHEAD as usize]);
    let upload = relay.reserve_upload(rid, sender, file, 0).unwrap();
    relay.put_chunk(rid, sender, file, 0, upload, chunk.clone()).unwrap();
    let delivered = timeout(Duration::from_secs(2), read).await.unwrap().unwrap().unwrap();
    assert_eq!(delivered.bytes, chunk);
}

fn read(
    relay: &Arc<Relay>,
    rid: &str,
    token: &str,
    file: &str,
    index: i32,
) -> tokio::task::JoinHandle<Result<Delivery, Failure>> {
    let (relay, rid, token, file) = (relay.clone(), rid.to_owned(), token.to_owned(), file.to_owned());
    tokio::spawn(async move { relay.chunk(&rid, &token, &file, index).await })
}

/// Waits until the sender has a demand for `index`.
async fn demanded(relay: &Relay, rid: &str, sender: &str, file: &str, index: i32) {
    let wanted = |d: &Demand| d.file == file && d.index == index;
    timeout(Duration::from_secs(2), async {
        while !relay.poll(rid, sender, 1, -1, -1, 0).await.unwrap().demands.iter().any(wanted) {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .expect("demand");
}

/// A room with an offered file of `size` bytes: (room, sender token, reader token, file).
fn offered(relay: &Relay, room: &str, size: i64) -> (String, String, String) {
    let proof = ids::session();
    let a = enter(relay, room, &proof, true, room).unwrap();
    let b = enter(relay, room, &proof, false, "guest").unwrap();
    let file = ids::participant();
    relay.start_file(room, &a.token, &file, size).unwrap();
    relay.offer(room, &a.token, &file, Bytes::from(vec![1u8; 40])).unwrap();
    (a.token, b.token, file)
}

#[tokio::test(flavor = "multi_thread")]
async fn attachment_idle_expiry() {
    let (clock, relay) = controlled();
    let (room, proof) = (ids::participant(), ids::session());
    let sender = enter(&relay, &room, &proof, true, "owner").unwrap().token;
    let recipient = enter(&relay, &room, &proof, false, "guest").unwrap().token;
    let (downloaded, idle) = (ids::participant(), ids::participant());
    for file in [&downloaded, &idle] {
        relay.start_file(&room, &sender, file, 1).unwrap();
        relay.offer(&room, &sender, file, Bytes::from(vec![0u8; 40])).unwrap();
    }

    keep_connected(&relay, &clock, &room, &sender, &recipient, 359);
    exchange(&relay, &room, &sender, &recipient, &downloaded).await;

    keep_connected(&relay, &clock, &room, &sender, &recipient, 1);
    fails(404, relay.expected_upload(&room, &sender, &idle, 0));
    fails(409, relay.expected_upload(&room, &sender, &downloaded, 0));
    keep_connected(&relay, &clock, &room, &sender, &recipient, 359);
    fails(404, relay.expected_upload(&room, &sender, &downloaded, 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn membership_retention_and_cleanup() {
    let (clock, relay) = controlled();
    let (id, proof) = (ids::participant(), ids::session());
    let a = enter(&relay, &id, &proof, true, "owner").unwrap();
    let b = enter(&relay, &id, &proof, false, "guest").unwrap();
    assert!(a.member != b.member && ids::valid(&a.member, 16));
    fails(403, enter(&relay, &id, &ids::session(), false, "guest"));
    replace_poll(&relay, &id, &b).await;

    let message = ids::participant();
    let body = Bytes::from(vec![0u8; 40]);
    relay.message(&id, &a.token, &message, body.clone()).unwrap();
    relay.message(&id, &a.token, &message, body.clone()).unwrap();
    assert_eq!(relay.poll(&id, &b.token, 0, -1, -1, 0).await.unwrap().events.len(), 1);

    let file = ids::participant();
    relay.start_file(&id, &a.token, &file, 1).unwrap();
    fails(409, relay.expected_upload(&id, &a.token, &file, 0));
    relay.offer(&id, &a.token, &file, body.clone()).unwrap();
    relay.offer(&id, &a.token, &file, body.clone()).unwrap();
    exchange(&relay, &id, &a.token, &b.token, &file).await;
    fails(409, relay.expected_upload(&id, &a.token, &file, 0));

    let late = enter(&relay, &id, &proof, false, "guest").unwrap();
    fails(404, relay.chunk(&id, &late.token, &file, 0).await);
    let batch = relay.poll(&id, &late.token, late.cursor, -1, -1, 0).await.unwrap();
    assert!(batch.events.is_empty() && batch.members.len() == 3);

    // Keep only B connected. The room survives loss of the sender.
    for n in 0..5 {
        clock.fetch_add(60_000, Ordering::SeqCst);
        relay.authenticate(&id, &b.token).unwrap();
        relay.cleanup();
        if n == 1 {
            fails(410, relay.authenticate(&id, &a.token));
            // The departed sender's offer waits for it during the grace period.
            fails(403, relay.expected_upload(&id, &b.token, &file, 0));
            let old = relay.poll(&id, &b.token, 0, -1, -1, 0).await.unwrap();
            assert!(old.gap && old.events.is_empty());
        }
    }
    keep_alive_for(&relay, &clock, &id, &b.token, FILE_GRACE);
    fails(404, relay.expected_upload(&id, &b.token, &file, 0));
    for _ in 0..140 {
        relay.message(&id, &b.token, &ids::participant(), body.clone()).unwrap();
    }
    let overrun = relay.poll(&id, &b.token, 2, -1, -1, 0).await.unwrap();
    assert!(overrun.gap && overrun.events.len() == 24);
    clock.fetch_add(SESSION_TTL, Ordering::SeqCst);
    relay.cleanup();
    fails(404, enter(&relay, &id, &proof, false, "guest"));
    assert_eq!(enter(&relay, &id, &proof, true, "owner").unwrap().cursor, 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_pending_chunk_and_offline_sender() {
    let (clock, relay) = controlled();
    let (id, proof) = (ids::participant(), ids::session());
    let a = enter(&relay, &id, &proof, true, "owner").unwrap();
    let b = enter(&relay, &id, &proof, false, "guest").unwrap();
    let c = enter(&relay, &id, &proof, false, "guest").unwrap();
    let file = ids::participant();
    relay.start_file(&id, &a.token, &file, 3 * 1024 * 1024).unwrap();
    relay.offer(&id, &a.token, &file, Bytes::from(vec![1u8; 40])).unwrap();
    let read = |token: &str, index: i32| {
        let (relay, id, token, file) = (relay.clone(), id.clone(), token.to_owned(), file.clone());
        tokio::spawn(async move { relay.chunk(&id, &token, &file, index).await })
    };
    let (first, second) = (read(&b.token, 1), read(&c.token, 1));
    timeout(Duration::from_secs(2), async {
        while relay.poll(&id, &a.token, 1, -1, -1, 0).await.unwrap().demands.is_empty() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(relay.expected_upload(&id, &a.token, &file, 1).unwrap(), full_chunk());
    let upload = relay.reserve_upload(&id, &a.token, &file, 1).unwrap();
    fails(400, relay.put_chunk(&id, &a.token, &file, 1, upload, Bytes::from(vec![0u8; 100])));
    assert_eq!(relay.chunk_memory(), 0);
    let chunk = Bytes::from(vec![7u8; full_chunk()]);
    // Both readers can join the same pending chunk before it is supplied.
    tokio::time::sleep(Duration::from_millis(50)).await;
    let upload = relay.reserve_upload(&id, &a.token, &file, 1).unwrap();
    assert_eq!(relay.chunk_memory(), chunk.len());
    relay.put_chunk(&id, &a.token, &file, 1, upload, chunk.clone()).unwrap();
    assert_eq!(first.await.unwrap().unwrap().bytes, chunk);
    assert_eq!(second.await.unwrap().unwrap().bytes, chunk);
    assert_eq!(relay.poll(&id, &a.token, 1, -1, -1, 0).await.unwrap().work, 1);
    fails(404, relay.chunk(&id, &b.token, &file, 3).await);
    fails(409, relay.expected_upload(&id, &a.token, &file, 1));

    // A reader shortly behind gets the cached chunk without a new upload.
    assert_eq!(read(&b.token, 1).await.unwrap().unwrap().bytes, chunk);
    assert_eq!(relay.poll(&id, &a.token, 1, -1, -1, 0).await.unwrap().work, 1);
    assert_eq!(relay.chunk_memory(), chunk.len());
    clock.fetch_add(16_000, Ordering::SeqCst);
    relay.cleanup();
    assert_eq!(relay.chunk_memory(), 0);

    let waiting = read(&b.token, 2);
    timeout(Duration::from_secs(2), async {
        while relay.poll(&id, &a.token, 1, -1, -1, 0).await.unwrap().demands.is_empty() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    })
    .await
    .unwrap();
    relay.withdraw(&id, &a.token).unwrap();
    fails(404, waiting.await.unwrap());
    fails(404, relay.chunk(&id, &b.token, &file, 2).await);
}

/// Keeps one member active while `millis` pass, with cleanups along the way.
fn keep_alive_for(relay: &Relay, clock: &AtomicI64, room: &str, token: &str, millis: i64) {
    for _ in 0..millis / 30_000 + 1 {
        clock.fetch_add(30_000, Ordering::SeqCst);
        relay.authenticate(room, token).unwrap();
        relay.cleanup();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn offers_and_rights_follow_the_browser_tab() {
    let (clock, relay) = controlled();
    let (id, proof) = (ids::participant(), ids::session());
    let (tab_a, tab_b) = (ids::session(), ids::session());
    let join = |create: bool, tab: &str| relay.enter_as(&id, &proof, create, "owner", "raw", None, Some(tab), None);
    let a = join(true, &tab_a).unwrap();
    let b = join(false, &tab_b).unwrap();
    fails(400, relay.enter_as(&id, &proof, false, "guest", "raw", None, Some("short"), None));
    let file = ids::participant();
    relay.start_file(&id, &a.token, &file, 3 * CHUNK).unwrap();
    relay.offer(&id, &a.token, &file, Bytes::from(vec![1u8; 40])).unwrap();
    let late = enter(&relay, &id, &proof, false, "guest").unwrap();

    // The sender's page reloads: its old membership ends without withdrawing the offer.
    relay.leave(&id, &a.token).unwrap();
    fails(503, relay.chunk(&id, &b.token, &file, 0).await);
    assert_eq!(relay.file_info(&id, &b.token, &file).unwrap(), (3 * CHUNK, false));
    let a2 = join(false, &tab_a).unwrap();
    assert_eq!(a2.member, a.member);
    assert_eq!(relay.file_info(&id, &b.token, &file).unwrap(), (3 * CHUNK, true));
    let reader = read(&relay, &id, &b.token, &file, 0);
    demanded(&relay, &id, &a2.token, &file, 0).await;
    let chunk = Bytes::from(vec![5u8; full_chunk()]);
    let upload = relay.reserve_upload(&id, &a2.token, &file, 0).unwrap();
    relay.put_chunk(&id, &a2.token, &file, 0, upload, chunk.clone()).unwrap();
    assert_eq!(reader.await.unwrap().unwrap().bytes, chunk);

    // The recipient rejoins in the same tab and keeps its right to the file. A fresh read
    // skips the cached copy and has the sender upload the chunk again.
    let b2 = join(false, &tab_b).unwrap();
    fails(410, relay.authenticate(&id, &b.token));
    assert_eq!(b2.member, b.member);
    assert_eq!(read(&relay, &id, &b2.token, &file, 0).await.unwrap().unwrap().bytes, chunk);
    let work = relay.poll(&id, &a2.token, 1, -1, -1, 0).await.unwrap().work;
    let again = {
        let (relay, id, token, file) = (relay.clone(), id.clone(), b2.token.clone(), file.clone());
        tokio::spawn(async move { relay.read_chunk(&id, &token, &file, 0, true).await })
    };
    demanded(&relay, &id, &a2.token, &file, 0).await;
    assert_eq!(relay.poll(&id, &a2.token, 1, -1, -1, 0).await.unwrap().work, work + 1);
    let upload = relay.reserve_upload(&id, &a2.token, &file, 0).unwrap();
    relay.put_chunk(&id, &a2.token, &file, 0, upload, chunk.clone()).unwrap();
    assert_eq!(again.await.unwrap().unwrap().bytes, chunk);
    fails(404, relay.chunk(&id, &late.token, &file, 0).await);
    fails(404, relay.file_info(&id, &late.token, &file));

    // Without its sender the offer ends after the grace period.
    relay.leave(&id, &a2.token).unwrap();
    keep_alive_for(&relay, &clock, &id, &b2.token, FILE_GRACE - 60_000);
    fails(503, relay.chunk(&id, &b2.token, &file, 1).await);
    keep_alive_for(&relay, &clock, &id, &b2.token, 60_000);
    fails(404, relay.chunk(&id, &b2.token, &file, 1).await);
    let (rooms, participants) = relay.counts();
    assert_eq!((rooms, participants), (1, 1));

    // The sender returns after the offer ended. Renewing it, as the client does after a new
    // membership, does not create it again for the people present now.
    let newcomer = enter(&relay, &id, &proof, false, "guest").unwrap();
    let a3 = join(false, &tab_a).unwrap();
    fails(404, relay.offer(&id, &a3.token, &file, Bytes::from(vec![1u8; 40])));
    fails(404, relay.file_info(&id, &b2.token, &file));
    fails(404, relay.file_info(&id, &newcomer.token, &file));
    // Sharing the file again is a new offer with a new ID.
    let again = ids::participant();
    relay.start_file(&id, &a3.token, &again, 3 * CHUNK).unwrap();
    relay.offer(&id, &a3.token, &again, Bytes::from(vec![2u8; 40])).unwrap();
    assert_eq!(relay.file_info(&id, &newcomer.token, &again).unwrap(), (3 * CHUNK, true));
}

#[tokio::test(flavor = "multi_thread")]
async fn chunk_memory_budget_and_reader_window() {
    let full = (CHUNK + CHUNK_OVERHEAD) as usize;
    let limits = Limits { chunk_memory: 3 * full, reader_window: 2, ..Limits::default() };
    let (_, relay) = limited(limits);
    let rooms: Vec<(String, (String, String, String))> =
        ["ra", "rb", "rc", "rd"].iter().map(|r| (r.to_string(), offered(&relay, r, 4 * CHUNK))).collect();
    let mut readers = Vec::new();
    for (room, (sender, reader, file)) in &rooms {
        for index in 0..2 {
            readers.push(read(&relay, room, reader, file, index));
            demanded(&relay, room, sender, file, index).await;
        }
    }
    // Waiting readers hold no memory. The window caps one reader's open requests.
    assert_eq!(relay.chunk_memory(), 0);
    let (ra, (a_sender, a_reader, a_file)) = &rooms[0];
    fails(429, relay.chunk(ra, a_reader, a_file, 2).await);

    // One room may use half of the budget, the relay all of it.
    let a0 = relay.reserve_upload(ra, a_sender, a_file, 0).unwrap();
    fails(429, relay.reserve_upload(ra, a_sender, a_file, 1));
    let (rb, (b_sender, _, b_file)) = &rooms[1];
    let (rc, (c_sender, _, c_file)) = &rooms[2];
    let (rd, (d_sender, _, d_file)) = &rooms[3];
    let b0 = relay.reserve_upload(rb, b_sender, b_file, 0).unwrap();
    let c0 = relay.reserve_upload(rc, c_sender, c_file, 0).unwrap();
    assert_eq!(relay.chunk_memory(), 3 * full);
    fails(429, relay.reserve_upload(rd, d_sender, d_file, 0));
    // An abandoned upload returns its memory.
    drop(b0);
    let d0 = relay.reserve_upload(rd, d_sender, d_file, 0).unwrap();

    relay.put_chunk(ra, a_sender, a_file, 0, a0, Bytes::from(vec![0u8; full])).unwrap();
    let delivered = readers.remove(0).await.unwrap().unwrap();
    // The delivered chunk is counted until its response and cache entry are gone.
    assert_eq!(relay.chunk_memory(), 3 * full);
    drop(delivered);
    relay.put_chunk(rc, c_sender, c_file, 0, c0, Bytes::from(vec![0u8; full])).unwrap();
    relay.put_chunk(rd, d_sender, d_file, 0, d0, Bytes::from(vec![0u8; full])).unwrap();
    // Room A's cached chunk 0 is released to make room for its next upload.
    relay.reserve_upload(ra, a_sender, a_file, 1).unwrap();
    for reader in readers.drain(..) {
        reader.abort();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn checksum_follows_offer_and_files_have_no_fixed_limit() {
    let (_, relay) = controlled();
    let (sender, reader, file) = offered(&relay, "room", 5 << 30);
    let digest = Bytes::from(vec![9u8; 60]);
    fails(404, relay.digest("room", &reader, &file));
    relay.put_digest("room", &sender, &file, digest.clone()).unwrap();
    relay.put_digest("room", &sender, &file, digest.clone()).unwrap();
    fails(409, relay.put_digest("room", &sender, &file, Bytes::from(vec![8u8; 60])));
    fails(403, relay.put_digest("room", &reader, &file, digest.clone()));
    assert_eq!(relay.digest("room", &reader, &file).unwrap(), digest);
    let events = relay.poll("room", &reader, 0, -1, -1, 0).await.unwrap().events;
    let kinds: Vec<(&str, &str)> = events.iter().map(|e| (e.id.as_str(), e.kind)).collect();
    assert_eq!(kinds, [(file.as_str(), "file"), (file.as_str(), "digest")]);

    // A file's checksum cannot be sent before its offer.
    let early = ids::participant();
    relay.start_file("room", &sender, &early, 10).unwrap();
    fails(409, relay.put_digest("room", &sender, &early, digest.clone()));

    // A chunk beyond 4 GiB is addressable.
    let index = (4i64 << 30) / CHUNK;
    let pending = read(&relay, "room", &reader, &file, index as i32);
    demanded(&relay, "room", &sender, &file, index as i32).await;
    assert_eq!(relay.expected_upload("room", &sender, &file, index as i32).unwrap(), full_chunk());
    pending.abort();

    let (_, capped) = limited(Limits { max_file_size: Some(1 << 20), ..Limits::default() });
    let proof = ids::session();
    let a = enter(&capped, "room", &proof, true, "owner").unwrap();
    capped.start_file("room", &a.token, &ids::participant(), 1 << 20).unwrap();
    fails(413, capped.start_file("room", &a.token, &ids::participant(), (1 << 20) + 1));
}

#[tokio::test]
async fn a_refused_checksum_can_be_sent_later() {
    let (_, relay) = controlled();
    let (sender, reader, file) = offered(&relay, "room", 10);
    let chat = |token: &str, id: &str| relay.message("room", token, id, Bytes::from(vec![0u8; 20]));
    // Chat pushes the offer out of the event buffer. Another member then reuses the file's ID.
    for _ in 0..200 {
        chat(&sender, &ids::participant()).unwrap();
    }
    chat(&reader, &file).unwrap();
    let digest = Bytes::from(vec![9u8; 60]);
    fails(409, relay.put_digest("room", &sender, &file, digest.clone()));
    // Once that message has left the buffer, the checksum still has its reserved space.
    for _ in 0..200 {
        chat(&sender, &ids::participant()).unwrap();
    }
    relay.put_digest("room", &sender, &file, digest.clone()).unwrap();
    assert_eq!(relay.digest("room", &reader, &file).unwrap(), digest);
}

fn full_chunk() -> usize {
    (CHUNK + CHUNK_OVERHEAD) as usize
}

/// A P-256 public key in SPKI form, as a browser sends it for the PNG transport.
fn client_key() -> String {
    use base64::Engine;
    let rng = ring::rand::SystemRandom::new();
    let private = ring::agreement::EphemeralPrivateKey::generate(&ring::agreement::ECDH_P256, &rng).unwrap();
    let point = private.compute_public_key().unwrap();
    let mut spki = vec![
        0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48,
        0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00,
    ];
    spki.extend_from_slice(point.as_ref());
    base64::engine::general_purpose::STANDARD.encode(spki)
}

#[tokio::test(flavor = "multi_thread")]
async fn file_events_stay_charged_while_their_file_lives() {
    let offer = Bytes::from(vec![1u8; 40]);
    // Both files are offered to the same two members and share one recipient list.
    let list = 2 * RECIPIENT_BYTES;
    let limits = Limits { event_memory: 1000 + list, ..Limits::default() };
    let (_, relay) = limited(limits);
    let (sender, _reader, file) = offered(&relay, "room", 10);
    let digest = Bytes::from(vec![2u8; 60]);
    relay.put_digest("room", &sender, &file, digest).unwrap();
    assert_eq!(relay.event_memory(), 100 + list);
    // Chat pushes the offer and checksum out of the event buffer; the file still holds them.
    for _ in 0..200 {
        relay.message("room", &sender, &ids::participant(), Bytes::from(vec![0u8; 20])).unwrap();
    }
    assert_eq!(relay.event_memory(), 1000 + list);
    let events = relay.poll("room", &sender, 0, -1, -1, 0).await.unwrap().events;
    assert!(!events.is_empty() && events.iter().all(|e| e.kind == "text"));
    drop(events);
    assert_eq!(relay.digest("room", &sender, &file).unwrap().len(), 60);
    // A new offer must fit the budget. Chat history makes way for it; files do not.
    let second = ids::participant();
    relay.start_file("room", &sender, &second, 10).unwrap();
    fails(429, relay.offer("room", &sender, &second, Bytes::from(vec![3u8; 950])));
    assert_eq!(relay.event_memory(), 100 + list);
    relay.offer("room", &sender, &second, offer.clone()).unwrap();
    // The offer sets aside space for its checksum.
    assert_eq!(relay.event_memory(), 140 + DIGEST_LIMIT + list);
    fails(413, relay.put_digest("room", &sender, &second, Bytes::from(vec![4u8; DIGEST_LIMIT + 1])));
    relay.withdraw("room", &sender).unwrap();
    for _ in 0..200 {
        relay.message("room", &sender, &ids::participant(), Bytes::from(vec![0u8; 1])).unwrap();
    }
    assert_eq!(relay.event_memory(), 128);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_replaced_membership_keeps_its_delivery_floor() {
    let (_, relay) = controlled();
    let (proof, tab) = (ids::session(), ids::session());
    let owner = enter(&relay, "room", &proof, true, "owner").unwrap();
    relay.message("room", &owner.token, &ids::participant(), Bytes::from(vec![0u8; 20])).unwrap();
    let first = relay.enter_as("room", &proof, false, "guest", "raw", None, Some(&tab), None).unwrap();
    assert_eq!((first.cursor, first.floor), (1, 1));
    // A message arrives while the tab switches transport; the new membership can still read it.
    relay.message("room", &owner.token, &ids::participant(), Bytes::from(vec![0u8; 20])).unwrap();
    let key = client_key();
    let second = relay.enter_as("room", &proof, false, "guest", "png", Some(&key), Some(&tab), None).unwrap();
    assert_eq!((second.cursor, second.floor), (2, 1));
    let missed = relay.poll("room", &second.token, first.cursor, -1, -1, 0).await.unwrap();
    assert!(!missed.gap && missed.events.len() == 1 && missed.events[0].sequence == 2);
    // A tab without a live membership starts at the latest event.
    let other = relay.enter_as("room", &proof, false, "guest", "raw", None, Some(&ids::session()), None).unwrap();
    assert_eq!((other.cursor, other.floor), (2, 2));
    fails(400, relay.poll("room", &other.token, 1, -1, -1, 0).await);
}

#[tokio::test]
async fn an_expired_tab_replays_text_from_its_original_join() {
    let (clock, relay) = controlled();
    let (proof, tab) = (ids::session(), ids::session());
    let host = enter(&relay, "room", &proof, true, "host").unwrap();
    let send = || relay.message("room", &host.token, &ids::participant(), Bytes::from_static(b"text")).unwrap();
    let join = |tab: &str, ticket: Option<&str>| {
        let mut user = relay.enter_as("room", &proof, false, "guest", "raw", None, Some(tab), None).unwrap();
        relay.negotiate("room", &user.token, 1, Features::ALL).unwrap();
        relay.resume_text("room", &mut user, ticket).unwrap();
        user
    };
    send();
    let first = join(&tab, None);
    let ticket = first.resume_ticket.as_deref();
    assert_eq!((first.floor, first.text_count), (1, 1));
    send();
    keep_alive_for(&relay, &clock, "room", &host.token, 130_000);
    let file = ids::participant();
    relay.start_file("room", &host.token, &file, 1).unwrap();
    relay.offer("room", &host.token, &file, Bytes::from_static(b"offer")).unwrap();
    for _ in 0..30 {
        send();
    }
    let resumed = join(&tab, ticket);
    assert_eq!((resumed.floor, resumed.cursor, resumed.text_count), (1, 33, 32));
    let batch = relay.poll("room", &resumed.token, first.cursor, -1, -1, 0).await.unwrap();
    assert!(batch.gap && batch.events.iter().all(|e| e.kind == "text"));
    assert_eq!((batch.text_count, batch.events.len()), (Some(26), 24));
    let tail = relay.poll("room", &resumed.token, batch.cursor, -1, -1, 0).await.unwrap();
    assert!(!tail.gap);
    assert_eq!((tail.text_count, tail.events.len()), (Some(32), 6));
    fails(400, relay.poll("room", &resumed.token, 0, -1, -1, 0).await);
    let fresh = join(&ids::session(), ticket);
    assert_eq!(fresh.floor, fresh.cursor);
    relay.leave("room", &resumed.token).unwrap();
    let altered = first.resume_ticket.unwrap().replacen("1.", "0.", 1);
    let invalid = join(&tab, Some(&altered));
    assert_eq!(invalid.floor, invalid.cursor);
}

#[tokio::test(flavor = "multi_thread")]
async fn chat_in_many_rooms_stays_within_the_event_budget() {
    let limit = 1000;
    let (_, relay) = limited(Limits { event_memory: limit, ..small_limits() });
    let proof = ids::session();
    let mut members = Vec::new();
    for room in ["a", "b", "c"] {
        members.push((room, enter(&relay, room, &proof, true, room).unwrap().token));
    }
    let reader = enter(&relay, "a", &proof, false, "guest").unwrap();
    let say = |n: usize| {
        let (room, token) = &members[n];
        relay.message(room, token, &ids::participant(), Bytes::from(vec![0u8; 400]))
    };
    say(0).unwrap();
    assert!(relay.event_memory() <= limit);
    say(1).unwrap();
    assert_eq!(relay.event_memory(), 800);
    // Each message fits alone, but not with the others: the third room is turned away.
    fails(429, say(2));
    assert_eq!(relay.event_memory(), 800);
    assert_eq!(relay.poll("c", &members[2].1, 0, -1, -1, 0).await.unwrap().cursor, 0);
    // A room's own history makes way for its next message; a reader behind it sees the gap.
    say(0).unwrap();
    assert_eq!(relay.event_memory(), 800);
    let behind = relay.poll("a", &reader.token, 0, -1, -1, 0).await.unwrap();
    assert!(behind.gap && behind.events.len() == 1);
    drop(behind);
    // Closed rooms release everything they held.
    relay.leave("a", &reader.token).unwrap();
    for (room, token) in &members {
        relay.leave(room, token).unwrap();
    }
    assert_eq!((relay.counts(), relay.event_memory()), ((0, 0), 0));
}

#[tokio::test(flavor = "multi_thread")]
async fn long_messages_stay_buffered_and_arrive_in_order() {
    let (_, relay) = limited(Limits { max_message_bytes: 300 * 1024, ..Limits::default() });
    let proof = ids::session();
    let owner = enter(&relay, "room", &proof, true, "owner").unwrap();
    let reader = enter(&relay, "room", &proof, false, "guest").unwrap();
    // A burst of full-size messages stays buffered for a reader that is briefly away.
    for n in 0..15u8 {
        relay.message("room", &owner.token, &ids::participant(), Bytes::from(vec![n; MESSAGE_LIMIT])).unwrap();
    }
    let (mut cursor, mut seen) = (reader.cursor, Vec::new());
    loop {
        let batch = relay.poll("room", &reader.token, cursor, -1, -1, 0).await.unwrap();
        assert!(!batch.gap);
        if batch.events.is_empty() {
            break;
        }
        seen.extend(batch.events.iter().map(|e| (e.body.len(), e.body[0])));
        cursor = batch.cursor;
    }
    assert_eq!(seen, (0..15).map(|n| (MESSAGE_LIMIT, n)).collect::<Vec<_>>());
    // An event larger than a whole batch still goes out on its own.
    relay.message("room", &owner.token, &ids::participant(), Bytes::from(vec![9u8; 300 * 1024])).unwrap();
    let batch = relay.poll("room", &reader.token, cursor, -1, -1, 0).await.unwrap();
    assert!(!batch.gap && batch.events.len() == 1 && batch.events[0].body.len() == 300 * 1024);
}

/// Signing out of the site ends the memberships of that site session in every room, with
/// their offers, and leaves everyone else as they were.
#[tokio::test(flavor = "multi_thread")]
async fn a_site_sign_out_ends_its_memberships_and_offers() {
    let (_, relay) = controlled();
    let proof = ids::session();
    let (shared, own) = (ids::participant(), ids::participant());
    let leaving = enter(&relay, &shared, &proof, true, "leaving").unwrap();
    let staying = enter(&relay, &shared, &proof, false, "staying").unwrap();
    let alone = enter(&relay, &own, &proof, true, "leaving").unwrap();
    let file = ids::participant();
    relay.start_file(&shared, &leaving.token, &file, 1).unwrap();
    relay.offer(&shared, &leaving.token, &file, Bytes::from(vec![1u8; 40])).unwrap();
    let before = relay.poll(&shared, &staying.token, staying.cursor, -1, -1, 0).await.unwrap();
    assert_eq!((before.members.len(), before.events.len()), (2, 1));
    assert_eq!(relay.counts(), (2, 3));

    relay.sign_out("unknown");
    assert_eq!(relay.counts(), (2, 3));
    relay.sign_out("leaving");
    // The room of the signed-out session alone is closed; the shared room goes on without it.
    assert_eq!(relay.counts(), (1, 1));
    fails(410, relay.poll(&shared, &leaving.token, 0, -1, -1, 0).await);
    fails(410, relay.poll(&own, &alone.token, 0, -1, -1, 0).await);
    let after = relay.poll(&shared, &staying.token, before.cursor, before.presence, -1, 0).await.unwrap();
    assert_eq!(after.members, vec![staying.member.clone()]);
    fails(404, relay.file_info(&shared, &staying.token, &file));
    // Its room ID is free again.
    assert!(enter(&relay, &own, &proof, true, "staying").unwrap().created);
}

/// Refused requests sweep all rooms at most once a second, and a full room sweeps none.
#[test]
fn refused_requests_do_not_sweep_all_rooms_each() {
    let limits = Limits { max_rooms: 2, max_room_members: 2, max_created_rooms: 8, ..Limits::default() };
    let (clock, relay) = limited(limits);
    let proof = ids::session();
    enter(&relay, "a", &proof, true, "one").unwrap();
    enter(&relay, "b", &proof, true, "two").unwrap();
    // The relay is full of live rooms: the refused request sweeps and finds nothing.
    clock.fetch_add(SESSION_TTL - 100, Ordering::SeqCst);
    fails(429, enter(&relay, "c", &proof, true, "three"));
    // Both rooms have expired by now, but the last sweep was a moment ago.
    clock.fetch_add(200, Ordering::SeqCst);
    fails(429, enter(&relay, "c", &proof, true, "three"));
    assert_eq!(relay.counts(), (2, 2));
    // A second later a refused request sweeps again and gets its room.
    clock.fetch_add(1000, Ordering::SeqCst);
    assert!(enter(&relay, "c", &proof, true, "three").unwrap().created);
    assert_eq!(relay.counts(), (1, 1));

    // A full room is refused without a sweep: the expired room elsewhere is left to the cleanup.
    let (clock, relay) = limited(Limits { max_room_members: 2, ..Limits::default() });
    enter(&relay, "old", &proof, true, "one").unwrap();
    clock.fetch_add(SESSION_TTL - 100, Ordering::SeqCst);
    enter(&relay, "full", &proof, true, "two").unwrap();
    enter(&relay, "full", &proof, false, "two").unwrap();
    clock.fetch_add(2000, Ordering::SeqCst);
    fails(429, enter(&relay, "full", &proof, false, "guest"));
    assert_eq!(relay.counts(), (2, 3));
    relay.cleanup();
    assert_eq!(relay.counts(), (1, 2));
}

/// A file's recipient list counts against the event budget. Offers made while nobody joined
/// or left share one list, and each keeps the recipients it was offered to.
#[tokio::test(flavor = "multi_thread")]
async fn recipient_lists_are_shared_and_charged() {
    let each = 40 + DIGEST_LIMIT;
    let (first_list, second_list) = (100 * RECIPIENT_BYTES, 101 * RECIPIENT_BYTES);
    let limit = 12 * each + first_list + second_list + 100;
    let (_, relay) = limited(Limits { event_memory: limit, ..Limits::default() });
    let proof = ids::session();
    let sender = enter(&relay, "room", &proof, true, "owner").unwrap().token;
    let guests: Vec<String> = (0..99).map(|_| enter(&relay, "room", &proof, false, "guest").unwrap().token).collect();
    let offer = || {
        let file = ids::participant();
        relay.start_file("room", &sender, &file, 1).unwrap();
        relay.offer("room", &sender, &file, Bytes::from(vec![1u8; 40])).map(|_| file)
    };
    let first = offer().unwrap();
    assert_eq!(relay.event_memory(), each + first_list);
    for _ in 0..9 {
        offer().unwrap();
    }
    assert_eq!(relay.event_memory(), 10 * each + first_list);
    // Someone joins: the next offer has a list of its own, which includes the newcomer.
    let late = enter(&relay, "room", &proof, false, "late").unwrap();
    let second = offer().unwrap();
    assert_eq!(relay.event_memory(), 11 * each + first_list + second_list);
    fails(404, relay.file_info("room", &late.token, &first));
    relay.file_info("room", &late.token, &second).unwrap();
    relay.file_info("room", &guests[0], &first).unwrap();
    // A list that does not fit the budget refuses its offer.
    enter(&relay, "room", &proof, false, "later").unwrap();
    fails(429, offer());
    assert_eq!(relay.event_memory(), 11 * each + first_list + second_list);
    // Files that end release their lists.
    relay.withdraw("room", &sender).unwrap();
    assert!(relay.event_memory() <= 11 * 40);
}
