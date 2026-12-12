pub const ROUTE_DOCUMENT: &[u8] = br#"{
    "spec": "routes", "version": 1,
    "s": [{ "n": [1] }, {}, {}, {}],
    "d": [{ "s": 1, "t": 2 }, { "s": 1, "t": 3 }],
    "r": [{ "s": [0], "d": [0] }, { "s": [0], "d": [1] }]
}"#;

pub const ROUTES: &str = r#"{
    "name": "routes", "version": 1,
    "inputTypeMember": "kind",
    "rules": {
        "header": "R0", "version": "R0", "record": "R1", "form": "R2", "member": "R3", "target": "R4",
        "emptyList": "R5", "lists": "R5", "blocks": "R6", "shared": "R7", "reachable": "R8", "unknown": "R9"
    },
    "blocks": [{ "kind": "stop", "key": "s" }, { "kind": "detour", "key": "d" }, { "kind": "route", "key": "r" }],
    "declarations": {
        "name": "declaration", "key": "e",
        "keys": { "name": "n", "subject": "s", "repeatable": "r", "shared": "h", "value": "v", "uses": "u" }
    },
    "chunks": { "name": "chunk", "key": "c", "keys": { "name": "n", "declaration": "d", "value": "v" } },
    "overlays": {
        "name": "overlay", "key": "o",
        "keys": {
            "name": "n", "declaration": "d", "scope": "s", "subjects": "u", "values": "v",
            "column": "c", "lengths": "l", "at": "a", "entries": "e"
        }
    },
    "kinds": [
        {
            "name": "stop", "keys": { "next": "n" }, "identity": [],
            "slots": [{ "role": "next", "arity": "set", "target": "stop" }]
        },
        {
            "name": "detour", "keys": { "skip": "s", "take": "t" }, "identity": [],
            "slots": [
                { "role": "skip", "arity": "one", "target": "stop" },
                { "role": "take", "arity": "one", "target": "stop" }
            ]
        },
        {
            "name": "route", "keys": { "starts": "s", "detours": "d" }, "identity": [],
            "slots": [
                { "role": "starts", "arity": "ordered", "target": "stop" },
                { "role": "detours", "arity": "set", "target": "detour" }
            ]
        }
    ],
    "roots": "route",
    "nodeRules": [],
    "cycles": { "rule": "R9", "through": [] },
    "references": { "rule": "R9", "forward": [] },
    "walks": {
        "route": {
            "from": "route", "roots": "starts", "step": "next",
            "rewrite": { "slot": "detours", "from": "skip", "to": "take" }
        }
    },
    "subjects": { "route": [{ "block": "route" }], "leg": [{ "block": "route" }, { "walk": "route" }] },
    "lifts": [],
    "extensions": []
}"#;

pub struct Random(pub u64);

impl Random {
    pub fn below(&mut self, bound: u64) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0 % bound
    }

    pub fn index(&mut self, bound: usize) -> usize {
        self.below(bound as u64) as usize
    }
}
