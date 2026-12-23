---
id: sql
title: "@happyvertical/sql: Database Interface"
sidebar_label: "@happyvertical/sql"
sidebar_position: 10
---

# @happyvertical/sql

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

Database interaction library with support for SQLite (including LibSQL/Turso), PostgreSQL, and DuckDB in the HAVE SDK.

## Overview

The `@happyvertical/sql` package provides a simple and consistent interface for interacting with SQL databases. It supports both SQLite/LibSQL and PostgreSQL with the same API, making it easy to develop locally with SQLite and deploy to production with PostgreSQL or Turso.

## Features

- **Unified API** for SQLite, LibSQL, PostgreSQL, and DuckDB
- **Template literal query interface** with automatic parameterization and shorthand aliases
- **DuckDB JSON support** for querying git-tracked JSON files with SQL
- **Vector search capabilities** with PostgreSQL pgvector and optional SQLite sqlite-vector
- **Optional SQLite notifications** with Honker for local development and tests
- **LibSQL/Turso support** with remote connections and encryption
- **Type-safe query results** with comprehensive TypeScript support
- **Simple CRUD operations** with minimal boilerplate
- **Connection pooling** and efficient resource management
- **Transaction support** with automatic commit/rollback
- **Schema synchronization** utilities for automatic table creation and migrations
- **Query building utilities** for complex WHERE conditions
- **No ORM overhead** - just raw SQL with safety features

## Installation

```bash
# Install with npm
npm install @happyvertical/sql

# Or with yarn
yarn add @happyvertical/sql

# Or with bun
bun add @happyvertical/sql
```

## Claude Code Context

Install Claude Code context files for AI-assisted development:

```bash
npx have-sql-context
```

This copies the package's `AGENT.md` documentation and `metadata.json` metadata to your project's `.claude/` directory, enabling Claude to provide better assistance when working with this package.

## Usage

### Connecting to a Database

```typescript
import { getDatabase } from '@happyvertical/sql';

// Connect to SQLite (in-memory)
const sqliteDb = await getDatabase({
  type: 'sqlite',
  url: ':memory:', // In-memory database
});

// Connect to SQLite (file)
const fileDb = await getDatabase({
  type: 'sqlite',
  url: 'file:./my-database.sqlite',
});

// Connect to LibSQL/Turso (remote)
const tursoDb = await getDatabase({
  type: 'sqlite',
  url: 'libsql://your-database.turso.io',
  authToken: process.env.TURSO_AUTH_TOKEN,
});

// Connect to PostgreSQL
const pgDb = await getDatabase({
  type: 'postgres',
  host: 'localhost',
  port: 5432,
  database: 'my_database',
  user: 'username',
  password: 'password',
});

// Connect to PostgreSQL via URL
const pgUrlDb = await getDatabase({
  type: 'postgres',
  url: 'postgresql://user:pass@localhost:5432/dbname',
});

// Connect to DuckDB (in-memory)
const duckDb = await getDatabase({
  type: 'duckdb',
  url: ':memory:',
  dataDir: './data', // Auto-register JSON files from this directory
  autoRegisterJSON: true,
  writeStrategy: 'none', // Read-only by default
});

// Connect to DuckDB (file-based)
const duckFileDb = await getDatabase({
  type: 'duckdb',
  url: 'my-database.duckdb',
  dataDir: './data',
  autoRegisterJSON: true,
  writeStrategy: 'immediate', // Auto-export changes to JSON files
});
```

### DuckDB-Specific Features

DuckDB provides unique capabilities for working with JSON files as data sources:

```typescript
// Auto-register JSON files as queryable tables
const db = await getDatabase({
  type: 'duckdb',
  url: ':memory:',
  dataDir: './data', // Scans this directory for .json files
  autoRegisterJSON: true,
  writeStrategy: 'none',
});

// If you have ./data/users.json and ./data/products.json,
// they're automatically available as tables
const users = await db.many`SELECT * FROM users WHERE active = ${true}`;
const products = await db.many`SELECT * FROM products WHERE price > ${100}`;

// Join across JSON files
const results = await db.many`
  SELECT u.name, p.title, o.total
  FROM users u
  JOIN orders o ON u.id = o.user_id
  JOIN products p ON o.product_id = p.id
  WHERE u.status = ${'active'}
`;

// Write-back strategies
// 'none' (default) - Read-only, perfect for git-tracked fixtures
// 'immediate' - Auto-export to JSON after insert/update
// 'manual' - Use exportTable() method for explicit control

const dbWithWrites = await getDatabase({
  type: 'duckdb',
  url: ':memory:',
  dataDir: './data',
  writeStrategy: 'manual',
});

await dbWithWrites.insert('users', {
  id: 'user-123',
  name: 'Alice',
  email: 'alice@example.com',
});

// Manually export to JSON file
await dbWithWrites.exportTable('users');
// Creates/updates ./data/users.json
```

#### Use Cases for DuckDB

- **Version-controlled datasets**: Track data changes in git alongside your code
- **Test fixtures**: SQL-queryable test data that's easy to review in pull requests
- **Configuration management**: Complex config files with relational queries
- **Analytics**: Run SQL queries over exported data without database setup
- **CI/CD pipelines**: Reproducible data for integration tests
- **Documentation**: Data samples that are both human and machine readable
```

### Executing Queries

The package provides template literal functions with both descriptive names and shorthand aliases:

- `many`/`oo` - Returns all rows from a query
- `single`/`oO` - Returns a single row
- `pluck`/`ox` - Returns a single value (first column of first row)
- `execute`/`xx` - Executes a statement (no return value)

```typescript
// Fetch all posts (using descriptive names)
const posts = await db.many`
  SELECT * FROM posts
  WHERE published = ${true}
  ORDER BY created_at DESC
`;

// Fetch a single post (using shorthand alias)
const post = await db.oO`
  SELECT * FROM posts
  WHERE id = ${postId}
`;

// Get a count (using descriptive name)
const count = await db.pluck`
  SELECT COUNT(*) FROM posts
  WHERE author = ${authorName}
`;
console.log(`Found ${count} posts by ${authorName}`);

// Execute a statement (using shorthand alias)
await db.xx`
  DELETE FROM posts
  WHERE id = ${postId}
`;

// Raw query with parameters
const { rows, rowCount } = await db.query(
  'SELECT * FROM posts WHERE status = ? AND created_at > ?',
  ['published', '2024-01-01']
);
```

#### How Template Literals Work Across Adapters

Template literal queries automatically handle the differences between database engines. When you write:

```typescript
const user = await db.single`SELECT * FROM users WHERE id = ${userId} AND status = ${status}`;
```

The interpolated values (`userId`, `status`) are extracted from the template and converted into parameterized queries using the correct placeholder format for the active adapter:

| Adapter    | Generated SQL                                              |
|------------|------------------------------------------------------------|
| SQLite     | `SELECT * FROM users WHERE id = ? AND status = ?`          |
| PostgreSQL | `SELECT * FROM users WHERE id = $1 AND status = $2`        |
| DuckDB     | `SELECT * FROM users WHERE id = ? AND status = ?`          |

Values are always passed as separate parameters, never interpolated into the SQL string. This means you write your queries once and they work across all supported databases with proper parameterization and protection against SQL injection.

### Using CRUD Helper Functions

```typescript
// Insert single record
const result = await db.insert('posts', {
  id: 'post-123',
  title: 'Hello World',
  content: 'This is my first post',
  author: 'Jane Doe',
  created_at: new Date().toISOString()
});

// Insert multiple records (batch)
await db.insert('posts', [
  { id: 'post-1', title: 'First Post', author: 'Alice' },
  { id: 'post-2', title: 'Second Post', author: 'Bob' }
]);

// Get a record by criteria
const post = await db.get('posts', { id: 'post-123' });

// List records with complex filters
const recentPosts = await db.list('posts', {
  author: 'Jane Doe',
  published: true,
  'created_at >': '2024-01-01'
});

// Update records
await db.update('posts',
  { id: 'post-123' }, // where criteria
  { title: 'Updated Title', updated_at: new Date().toISOString() } // data to set
);

// Get or insert (upsert pattern)
const user = await db.getOrInsert('users',
  { email: 'new@example.com' }, // search criteria
  { id: 'user-new', name: 'New User', email: 'new@example.com' } // data to insert if not found
);

// Delete records (requires at least one WHERE condition for safety)
await db.delete('posts', { id: 'post-123' });
await db.delete('logs', { level: 'debug', 'created_at <': '2024-01-01' });

// Count records
const totalPosts = await db.count('posts'); // Count all
const publishedCount = await db.count('posts', { published: true }); // Count filtered
console.log(`${publishedCount} published out of ${totalPosts} total posts`);

// Create a table-specific helper
const postsTable = db.table('posts');
const post = await postsTable.get({ id: 'post-123' });
const newPost = await postsTable.insert({
  id: 'post-456',
  title: 'Another Post',
  content: 'More content here',
  author: 'John Smith'
});
```

### Using Transactions

```typescript
// Execute multiple operations in a transaction
await db.transaction(async (tx) => {
  // Use transaction object with the same API as db
  await tx.execute`
    INSERT INTO categories (name)
    VALUES (${categoryName})
  `;

  const categoryId = await tx.pluck`
    SELECT id FROM categories
    WHERE name = ${categoryName}
  `;

  await tx.execute`
    INSERT INTO posts (title, category_id, created_at)
    VALUES (${title}, ${categoryId}, ${new Date().toISOString()})
  `;

  // Transaction automatically commits if no errors
  // Or rolls back if any error is thrown
});

// Use CRUD operations within transactions
await db.transaction(async (tx) => {
  const user = await tx.insert('users', {
    id: 'user-123',
    email: 'user@example.com',
    name: 'John Doe'
  });

  await tx.insert('user_profiles', {
    user_id: 'user-123',
    bio: 'Software developer'
  });
});
```

### Advanced Query Building

```typescript
import { buildWhere } from '@happyvertical/sql';

// Build complex WHERE clauses with flexible operators
const { sql, values } = buildWhere({
  status: 'active',                    // equals (default)
  'price >': 100,                     // greater than
  'stock <=': 5,                      // less than or equal
  'category in': ['electronics', 'books'], // IN clause
  'name like': '%shirt%',             // LIKE pattern matching
  'deleted_at': null,                 // IS NULL
  'updated_at !=': null               // IS NOT NULL
});

// Use in template literal queries
const products = await db.many`SELECT * FROM products ${sql}`;
```

Condition keys are validated as plain SQL identifiers. Expression keys must be
wrapped in `raw()`, which asserts the SQL is caller-authored rather than derived
from a request:

```typescript
import { buildWhere, raw } from '@happyvertical/sql';

buildWhere({ [raw('LOWER(status) =')]: 'paid' });
// WHERE LOWER(status) = $1
```

A `raw()` key is valid only in the process that created it. Do not store it or
send it elsewhere; call `raw()` where the query is built. `buildAggregate`
accepts `count`, `sum`, `avg`, `min` and `max` as `fn`; list any other function
in its `allowFunctions` option.

### Schema Synchronization

```typescript
import { syncSchema } from '@happyvertical/sql';

// Define schema as SQL DDL
const schema = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE,
    created_at TEXT,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS posts (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id),
    title TEXT NOT NULL,
    content TEXT,
    published BOOLEAN DEFAULT false,
    created_at TEXT
  );
`;

// Synchronize schema (creates tables and adds missing columns)
await syncSchema({ db, schema });

// Check if table exists
const exists = await db.tableExists('users');
```

### Vector Search

PostgreSQL exposes `db.vector` through pgvector. SQLite keeps the LibSQL adapter
path by default, but local development and tests can opt into sqlite-vector with
native SQLite capabilities.

```typescript
const db = await getDatabase({
  type: 'sqlite',
  url: 'file:./dev.db',
  capabilities: {
    vector: { quantization: 'turbo4', preload: true },
  },
});

await db.vector?.ensureColumn('documents', 'embedding', 1536);
await db.vector?.upsertVector('documents', { id: 'doc-1' }, 'embedding', vector);
await db.vector?.ensureIndex('documents', 'embedding', { metric: 'cosine' });

const similarDocs = await db.vector?.search(
  'documents',
  'embedding',
  queryEmbedding,
  {
    limit: 10,
    metric: 'cosine',
    where: 'status = $2',
    params: ['published'],
  },
);

await db.close?.();
```

The optional SQLite vector package is loaded lazily with
`@sqliteai/sqlite-vector`'s `getExtensionPath()`. Schema changes happen only
when `ensureColumn()` or `ensureIndex()` is called. Remote `libsql://`, `http://`,
and `https://` URLs are rejected when native SQLite capabilities are enabled.

### Optional SQLite Notifications

SQLite notifications are also opt-in and use `@russellthehippo/honker-node` as a
sidecar connection to the same local file. Honker bootstraps its `_honker_*`
tables on open and requires a file-backed database, so `:memory:` is rejected
when notifications are enabled.

```typescript
const db = await getDatabase({
  type: 'sqlite',
  url: 'file:./dev.db',
  capabilities: {
    notifications: { watcherBackend: 'polling' },
  },
});

const listener = db.notifications!.listen('jobs');
await db.notifications!.notify('jobs', { id: 'job-1' });

for await (const message of listener) {
  console.log(message.channel, message.payload);
  break;
}

await db.notifications!.waitForUpdate({ timeoutMs: 5000 });
await db.notifications!.prune({ maxKeep: 1000 });
await db.close?.();
```

Install the optional peers only where these local capabilities are needed:

```bash
pnpm add -D @sqliteai/sqlite-vector @russellthehippo/honker-node
```

`sqlite-vector` uses a custom license declared as `SEE LICENSE IN LICENSE.md`;
keep it opt-in and review the upstream license before shipping it outside
development or test environments.

## Writing Custom Adapters

To add support for a new database, implement the `DatabaseInterface`:

```typescript
import { DatabaseInterface, QueryResult, TableInterface } from '@happyvertical/sql';

export class MyDatabaseAdapter implements DatabaseInterface {
  client: any; // Your database client

  constructor(options: MyDatabaseOptions) {
    // Initialize database connection
  }

  // Template literal queries (required)
  async many(strings: TemplateStringsArray, ...vars: any[]): Promise<Record<string, any>[]> {
    const { sql, values } = this.buildQuery(strings, vars);
    const result = await this.client.query(sql, values);
    return result.rows;
  }

  async single(strings: TemplateStringsArray, ...vars: any[]): Promise<Record<string, any> | null> {
    const rows = await this.many(strings, ...vars);
    return rows[0] || null;
  }

  async pluck(strings: TemplateStringsArray, ...vars: any[]): Promise<any> {
    const row = await this.single(strings, ...vars);
    return row ? Object.values(row)[0] : null;
  }

  async execute(strings: TemplateStringsArray, ...vars: any[]): Promise<void> {
    const { sql, values } = this.buildQuery(strings, vars);
    await this.client.query(sql, values);
  }

  // Shorthand aliases
  oo = this.many;
  oO = this.single;
  ox = this.pluck;
  xx = this.execute;

  // Object-relational methods
  async insert(table: string, data: Record<string, any> | Record<string, any>[]): Promise<QueryResult> {
    // Implement batch insert support
  }

  async get(table: string, where: Record<string, any>): Promise<Record<string, any> | null> {
    // Implement single record retrieval
  }

  async list(table: string, where: Record<string, any>): Promise<Record<string, any>[]> {
    // Implement filtered list retrieval
  }

  async update(table: string, where: Record<string, any>, data: Record<string, any>): Promise<QueryResult> {
    // Implement record update
  }

  async upsert(
    table: string,
    conflictColumns: string[],
    data: Record<string, any>,
    options?: { nullsDistinct?: boolean },
  ): Promise<QueryResult> {
    // Implement UPSERT using database-specific syntax
    // NULL conflict-column values match existing NULL values by default
    // Pass { nullsDistinct: true } to preserve database-native NULL-distinct behavior
  }

  // Raw query execution
  async query(sql: string, ...vars: any[]): Promise<{ rows: Record<string, any>[]; rowCount: number }> {
    // Execute raw SQL with parameters
  }

  // Schema management
  async tableExists(table: string): Promise<boolean> {
    // Check if table exists
  }

  // Transaction support (optional but recommended)
  async transaction<T>(callback: (tx: DatabaseInterface) => Promise<T>): Promise<T> {
    // Implement transaction with automatic commit/rollback
  }

  // Helper: Build parameterized query
  private buildQuery(strings: TemplateStringsArray, vars: any[]) {
    // Convert template literal to parameterized query
    // Handle database-specific placeholder format (? vs $1, $2...)
  }

  // Table interface factory
  table(name: string): TableInterface {
    return {
      insert: (data) => this.insert(name, data),
      get: (where) => this.get(name, where),
      list: (where) => this.list(name, where),
      update: (where, data) => this.update(name, where, data)
    };
  }
}
```

### Registering Your Adapter

Update the factory function in `index.ts`:

```typescript
export async function getDatabase(options: GetDatabaseOptions): Promise<DatabaseInterface> {
  if (options.type === 'mydatabase') {
    const { MyDatabaseAdapter } = await import('./mydatabase.js');
    return new MyDatabaseAdapter(options);
  }
  // ... other adapters
}
```

### Implementation Guidelines

- **Parameter Placeholders**: Use `?` for positional (SQLite) or `$1, $2...` for numbered (PostgreSQL)
- **Batch Operations**: Support array data in `insert()` for performance
- **Error Handling**: Wrap database errors in `DatabaseError` from `@happyvertical/utils`
- **Transactions**: Acquire dedicated client from pool or reuse existing connection
- **UPSERT Syntax**: Use database-specific ON CONFLICT handling
- **Type Coercion**: Handle database-specific type conversions appropriately

## Important Notes

- **Always use parameterized queries** with template literals or the query method
- **Never use variables for table or column names** - only for values
- **Validate user input** before using in table/column names
- **Use transactions** for related operations that should be atomic
- **Keep SQL ANSI-compatible** when possible for database portability
- **Use appropriate indexes** for frequently queried columns
- **Handle connection errors** gracefully with proper error handling

## API Reference

See the [API documentation](https://happyvertical.github.io/sdk/modules/_have_sql.html) for detailed information on all available methods and options.

## License

This package is part of the HAVE SDK and is licensed under the MIT License - see the [LICENSE](../../LICENSE) file for details.
