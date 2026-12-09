# Runtime conformance fixtures

Each version 1 JSON file has a matching Norn source file. A fixture can declare connector manifests. Its initial step and each scenario's steps specify integer epoch milliseconds. Start a fresh program for each scenario. Run it to quiescence at every step and serialize and restore it before the next step. When a step includes an answer, deliver it before running that step.

Compare the program status, new external requests, notifications, and result at each step. Request aliases in the expected opening sequence stand for whichever request IDs the implementation allocated. Answers reference those aliases and entries in the fixture's reply table. Internal spawn handles, request IDs, and the representation of continuations and lexical environments are implementation-specific.

An omitted `opened` or `said` expects an empty sequence. An omitted `result` expects no result. Values and replies use the tagged objects shown in the fixtures. The TypeScript runtime consumes these files in `test/runtime/conformance.test.ts`.
