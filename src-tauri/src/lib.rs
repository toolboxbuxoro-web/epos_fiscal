use tauri_plugin_sql::{Migration, MigrationKind};

mod pospoint_watch;
mod printer;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let migrations = vec![
        Migration {
            version: 1,
            description: "create_initial_tables",
            sql: include_str!("../migrations/001_initial.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 2,
            description: "create_logs_table",
            sql: include_str!("../migrations/002_logs.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 3,
            description: "inventory_sync_pending_confirms",
            sql: include_str!("../migrations/003_inventory_sync.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 4,
            description: "drop_legacy_excel_items",
            sql: include_str!("../migrations/004_drop_legacy_items.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 5,
            description: "drop_legacy_epos_url",
            sql: include_str!("../migrations/005_drop_legacy_epos_url.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 6,
            description: "revert_legacy_url",
            sql: include_str!("../migrations/006_revert_legacy_url.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 7,
            description: "force_jsonrpc_url",
            sql: include_str!("../migrations/007_force_jsonrpc_url.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 8,
            description: "refunds",
            sql: include_str!("../migrations/008_refunds.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 9,
            description: "fiscal_receipts_card_kind",
            sql: include_str!("../migrations/009_fiscal_receipts_card_kind.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 10,
            description: "fiscal_receipts_excluded_payment",
            sql: include_str!("../migrations/010_fiscal_receipts_excluded_payment.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 11,
            description: "logs_telemetry",
            sql: include_str!("../migrations/011_logs_telemetry.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 12,
            description: "zero_sum_not_required",
            sql: include_str!("../migrations/012_zero_sum_not_required.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 13,
            description: "partial_refunds",
            sql: include_str!("../migrations/013_partial_refunds.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 14,
            description: "history_search",
            sql: include_str!("../migrations/014_history_search.sql"),
            kind: MigrationKind::Up,
        },
        Migration {
            version: 15,
            description: "sales_sync",
            sql: include_str!("../migrations/015_sales_sync.sql"),
            kind: MigrationKind::Up,
        },
    ];

    tauri::Builder::default()
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_sql::Builder::default()
                .add_migrations("sqlite:epos_fiscal.db", migrations)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            printer::list_printers,
            printer::print_test_qr,
            printer::print_fiscal_receipt,
            printer::print_z_report,
            pospoint_watch::pospoint_probe_raw,
            pospoint_watch::pospoint_ui,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
