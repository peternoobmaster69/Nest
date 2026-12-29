BEGIN TRY

BEGIN TRAN;

-- CreateTable
CREATE TABLE [dbo].[McpAccessToken] (
    [id] NVARCHAR(1000) NOT NULL,
    [workspaceId] NVARCHAR(1000) NOT NULL,
    [userId] NVARCHAR(1000) NOT NULL,
    [name] NVARCHAR(120) NOT NULL,
    [tokenPrefix] VARCHAR(24) NOT NULL,
    [tokenHash] VARCHAR(64) NOT NULL,
    [scope] VARCHAR(16) NOT NULL CONSTRAINT [McpAccessToken_scope_df] DEFAULT 'READ',
    [expiresAt] DATETIME2,
    [lastUsedAt] DATETIME2,
    [revokedAt] DATETIME2,
    [createdAt] DATETIME2 NOT NULL CONSTRAINT [McpAccessToken_createdAt_df] DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT [McpAccessToken_pkey] PRIMARY KEY CLUSTERED ([id]),
    CONSTRAINT [McpAccessToken_tokenHash_key] UNIQUE NONCLUSTERED ([tokenHash])
);

-- CreateIndex
CREATE NONCLUSTERED INDEX [McpAccessToken_workspaceId_revokedAt_createdAt_idx] ON [dbo].[McpAccessToken]([workspaceId], [revokedAt], [createdAt]);

-- CreateIndex
CREATE NONCLUSTERED INDEX [McpAccessToken_userId_revokedAt_idx] ON [dbo].[McpAccessToken]([userId], [revokedAt]);

COMMIT TRAN;

END TRY
BEGIN CATCH

IF @@TRANCOUNT > 0
BEGIN
    ROLLBACK TRAN;
END;
THROW

END CATCH
