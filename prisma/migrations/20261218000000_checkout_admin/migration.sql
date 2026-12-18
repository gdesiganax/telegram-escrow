-- AlterTable
ALTER TABLE `deals` ADD COLUMN `checkoutAmountKobo` BIGINT NULL,
    ADD COLUMN `checkoutReference` VARCHAR(100) NULL,
    ADD COLUMN `checkoutUrl` VARCHAR(255) NULL,
    ADD COLUMN `paystackRefundId` VARCHAR(64) NULL,
    ADD COLUMN `settledAt` DATETIME(3) NULL,
    ADD COLUMN `settledByTgId` BIGINT NULL,
    ADD COLUMN `settlementNote` VARCHAR(255) NULL;

-- CreateTable
CREATE TABLE `admin_users` (
    `tgId` BIGINT NOT NULL,
    `permissions` VARCHAR(255) NOT NULL,
    `grantedByTgId` BIGINT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`tgId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `admin_audit` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `actorTgId` BIGINT NOT NULL,
    `action` VARCHAR(64) NOT NULL,
    `target` VARCHAR(191) NULL,
    `metadata` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `admin_audit_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE UNIQUE INDEX `deals_checkoutReference_key` ON `deals`(`checkoutReference`);

