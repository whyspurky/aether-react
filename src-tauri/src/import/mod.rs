// импорт списков: парсеры форматов и сопоставление с каталогом
// запись в soundcloud не делается, результат используется только локально

pub mod matcher;
pub mod parser;

#[tauri::command]
pub fn import_parse(
    filename: String,
    content: String,
) -> Result<parser::ParsedImport, String> {
    parser::parse_import(&filename, &content)
}
