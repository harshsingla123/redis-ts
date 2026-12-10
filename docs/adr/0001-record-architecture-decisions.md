# 1. Record architecture decisions

Date: 2026-12-10

## Status

Accepted

## Context

This project makes design decisions that are worth explaining later: how the RESP parser handles
partial input, how sorted sets are stored, when the append-only file is synced to disk, and how
replicas resynchronise. Without a record, the reasons behind these choices get lost.

## Decision

We will keep Architecture Decision Records (ADRs) in `docs/adr/`, as described by Michael Nygard
in
[Documenting Architecture Decisions](https://cognitect.com/blog/2011/11/15/documenting-architecture-decisions).

Each ADR is a short Markdown file named `NNNN-title-with-dashes.md`, with the sections Status,
Context, Decision and Consequences. An ADR is never rewritten after it is accepted; a later ADR
supersedes it instead.

## Consequences

- Each significant design choice gets a short written rationale and the alternatives considered.
- Reviewers and interviewers can follow why the system looks the way it does.
- Writing an ADR takes a few minutes per decision.
