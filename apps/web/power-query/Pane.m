section Section1;

// Pane Power Query template (SECURITY.md §20.4, PRI-187).
// The workbook holds the address of your Pane server and these queries, and nothing else:
// no token, no credential, no data. Excel asks for the token the first time you refresh
// (Basic: any user name, the token as the password) and keeps it in your Windows profile.

shared CellarOrigin = "https://pane.example.invalid" meta [IsParameterQuery = true, IsParameterQueryRequired = true, Type = "Text"];

FetchTransactionsPage = (cursor as nullable text) as record =>
    let
        query = if cursor = null then [limit = "1000"] else [limit = "1000", cursor = cursor],
        response = Json.Document(Web.Contents(CellarOrigin, [RelativePath = "export/v1/transactions", Query = query]))
    in
        [rows = response[transactions], nextCursor = response[nextCursor]];

shared Accounts = let
    response = Json.Document(Web.Contents(CellarOrigin, [RelativePath = "export/v1/accounts"])),
    columns = {"id", "connectionId", "institutionName", "accountType", "status", "name", "mask"},
    table = Table.FromRecords(response[accounts], columns, MissingField.UseNull)
in
    Table.TransformColumnTypes(table, List.Transform(columns, each {_, type nullable text}));

// One row per sync per account. balanceId is the stable row key; pulledAt is an ISO-8601 UTC timestamp.
shared BalanceHistory = let
    response = Json.Document(Web.Contents(CellarOrigin, [RelativePath = "export/v1/balances"])),
    columns = {"balanceId", "accountId", "pulledAt", "current", "available"},
    table = Table.FromRecords(response[balances], columns, MissingField.UseNull)
in
    Table.TransformColumnTypes(table, {{"balanceId", type nullable text}, {"accountId", type nullable text}, {"pulledAt", type nullable text}, {"current", type nullable number}, {"available", type nullable number}});

// A page can hold few or no rows while nextCursor is still set (dates are filtered after decryption),
// so this loops until nextCursor is null.
shared Transactions = let
    pages = List.Generate(
        () => FetchTransactionsPage(null),
        each _ <> null,
        each if [nextCursor] = null then null else FetchTransactionsPage([nextCursor]),
        each [rows]),
    columns = {"id", "accountId", "postedDate", "transactedDate", "amount", "currency", "description", "merchant", "status", "categoryId"},
    table = Table.FromRecords(List.Combine(pages), columns, MissingField.UseNull)
in
    Table.TransformColumnTypes(table, List.Transform(columns, each {_, if _ = "amount" then type nullable number else type nullable text}));
