import type { MigrationBuilder } from 'node-pg-migrate';

export function up(pgm: MigrationBuilder): void {
  pgm.addColumns('links', {
    disabled_at: { type: 'timestamptz' },
    redirect_revision: { type: 'bigint', notNull: true, default: 0 },
  });
}

export function down(pgm: MigrationBuilder): void {
  pgm.dropColumns('links', ['disabled_at', 'redirect_revision']);
}
