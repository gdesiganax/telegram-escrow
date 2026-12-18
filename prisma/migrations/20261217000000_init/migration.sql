-- CreateTable
CREATE TABLE `users` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `tgId` BIGINT NOT NULL,
    `username` VARCHAR(64) NULL,
    `firstName` VARCHAR(128) NOT NULL,
    `bankCode` VARCHAR(16) NULL,
    `bankName` VARCHAR(128) NULL,
    `accountNumber` VARCHAR(10) NULL,
    `accountName` VARCHAR(191) NULL,
    `paystackCustomerCode` VARCHAR(64) NULL,
    `transferRecipientCode` VARCHAR(64) NULL,
    `isBanned` BOOLEAN NOT NULL DEFAULT false,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `users_tgId_key`(`tgId`),
    INDEX `users_username_idx`(`username`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `deals` (
    `id` CHAR(36) NOT NULL,
    `shortCode` VARCHAR(16) NOT NULL,
    `groupChatId` BIGINT NOT NULL,
    `groupMessageId` INTEGER NULL,
    `buyerTgId` BIGINT NOT NULL,
    `sellerTgId` BIGINT NOT NULL,
    `amountKobo` BIGINT NOT NULL,
    `feeKobo` BIGINT NOT NULL,
    `feePayer` ENUM('BUYER', 'SELLER', 'SPLIT') NOT NULL DEFAULT 'BUYER',
    `status` ENUM('PENDING_ACCEPT', 'AWAITING_PAYMENT', 'FUNDED', 'DELIVERED', 'RELEASING', 'RELEASED', 'DISPUTED', 'REFUNDING', 'REFUNDED', 'CANCELLED') NOT NULL DEFAULT 'PENDING_ACCEPT',
    `terms` TEXT NOT NULL,
    `virtualAccountNumber` VARCHAR(20) NULL,
    `virtualBankName` VARCHAR(128) NULL,
    `virtualAccountName` VARCHAR(191) NULL,
    `paystackDvaId` VARCHAR(32) NULL,
    `paystackCustomerCode` VARCHAR(64) NULL,
    `amountPaidKobo` BIGINT NOT NULL DEFAULT 0,
    `paymentReference` VARCHAR(128) NULL,
    `payoutStatus` ENUM('NONE', 'PENDING', 'SUCCESS', 'FAILED') NOT NULL DEFAULT 'NONE',
    `payoutReference` VARCHAR(64) NULL,
    `payoutTransferCode` VARCHAR(64) NULL,
    `payoutKobo` BIGINT NULL,
    `refundRecipientCode` VARCHAR(64) NULL,
    `disputeReason` TEXT NULL,
    `disputedByTgId` BIGINT NULL,
    `resolvedByTgId` BIGINT NULL,
    `fundedAt` DATETIME(3) NULL,
    `releasedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `deals_shortCode_key`(`shortCode`),
    UNIQUE INDEX `deals_virtualAccountNumber_key`(`virtualAccountNumber`),
    UNIQUE INDEX `deals_payoutReference_key`(`payoutReference`),
    INDEX `deals_groupChatId_status_idx`(`groupChatId`, `status`),
    INDEX `deals_buyerTgId_status_idx`(`buyerTgId`, `status`),
    INDEX `deals_sellerTgId_status_idx`(`sellerTgId`, `status`),
    INDEX `deals_status_idx`(`status`),
    INDEX `deals_paystackCustomerCode_idx`(`paystackCustomerCode`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `deal_events` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `dealId` CHAR(36) NOT NULL,
    `actorTgId` BIGINT NOT NULL,
    `action` VARCHAR(64) NOT NULL,
    `metadata` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `deal_events_dealId_createdAt_idx`(`dealId`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `processed_webhooks` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `reference` VARCHAR(191) NOT NULL,
    `eventType` VARCHAR(64) NOT NULL,
    `processedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `processed_webhooks_reference_key`(`reference`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `platform_settings` (
    `key` VARCHAR(64) NOT NULL,
    `value` VARCHAR(255) NOT NULL,

    PRIMARY KEY (`key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `chat_groups` (
    `chatId` BIGINT NOT NULL,
    `title` VARCHAR(255) NULL,
    `isActive` BOOLEAN NOT NULL DEFAULT true,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    PRIMARY KEY (`chatId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `deal_events` ADD CONSTRAINT `deal_events_dealId_fkey` FOREIGN KEY (`dealId`) REFERENCES `deals`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

