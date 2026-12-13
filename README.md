# The Colonel Blotto Problem — Trò chơi chiến thuật đa người chơi

Ứng dụng web chơi game chiến thuật nhiều người chơi dựa trên biến thể bài toán Colonel Blotto. Dựng bằng **TypeScript + Node.js**, dùng chung kiểu dữ liệu giữa server và client, chạy trên HTTP built-in (không cần express/socket.io), giao diện pixel 2D đơn giản, màu nhã nhặn.

## Luật chơi (bắt buộc)

### Khởi tạo
- Có `k` người chơi (`k >= 2`).
- Có `n` tường thành đánh số `1..n`, tường thành thứ `i` có giá trị `a[i]` điểm.
- Mỗi người chơi bắt đầu với `m` người lính.

### Diễn biến từng lượt (chiếm từng thành một)
- Tường thành được tranh chấp lần lượt theo thứ tự từ 1 đến `n`; mỗi thành chỉ tranh chấp **1 lần**, không tái chiếm.
- Ở mỗi lượt, mỗi người chơi còn lính đồng thời chọn số lính `x` gửi vào tường thành hiện tại: `1 <= x <= số lính hiện có`. Người có `0` lính không tham gia các lượt sau.

### Thắng / hòa / thua & cập nhật quân
Tại tường thành hiện tại có `a[j]` điểm, gọi `M` là số lính cao nhất được gửi vào, `c` là số người chơi cùng đạt `M`:

- **`c = 1` (duy nhất 1 người cao nhất):** Người này chiếm thành, nhận đủ `a[j]` điểm và **giữ lại** toàn bộ `M` quân đã gửi để tái sử dụng. Những người khác (đặt ít hơn `M`) nhận `0` điểm và **mất toàn bộ** quân đã gửi.
- **`c >= 2` (từ 2 người trở lên cùng cao nhất `M`):** Mỗi người trong nhóm `c` nhận `Math.floor(a[j] / c)` điểm (chia đều lấy phần nguyên), nhưng **mất toàn bộ `M` quân** đã gửi. Người đặt ít hơn `M` nhận `0` điểm và **mất toàn bộ** quân đã gửi.

### Tầm nhìn (bộ nhớ 1 lượt)
- Lượt 1: chỉ thấy thông số khởi tạo (`k`, `n`, `m`, dãy điểm `a[i]`, điểm/lính hiện tại).
- Từ lượt `t >= 2`: chỉ thấy số quân mỗi người chơi đã đặt ở **lượt ngay trước (`t-1`)**. Không thấy lịch sử từ lượt `t-2` trở về trước. Không thấy nước đi của người khác trong lượt hiện tại trước khi chốt.

### Kết thúc ván đấu
- Kết thúc khi xét hết `n` tường thành hoặc tất cả người chơi hết quân.
- Người có tổng điểm cao nhất thắng. Nếu số điểm bằng nhau có nhiều người thắng chung cuộc.

## Cấu trúc repo

```
package.json          # npm scripts + devDep typescript (^5.5)
tsconfig.json         # strict, ES2022, commonjs, outDir dist
src/shared/types.ts   # kiểu dữ liệu chia sẻ (engine + server)
src/engine/blotto.ts  # game engine thuần (pure, không I/O)
src/engine/blotto.test.ts
src/server/server.ts  # HTTP server + REST API
src/server/room-manager.ts
src/server/server.test.ts
public/index.html     # giao diện pixel 2D
public/app.js         # client JS thuần (REST polling)
public/style.css      # style
README.md
```

## Cách chạy

### Yêu cầu
- Node.js >= 18 (đã có v24 trong môi trường).
- TypeScript được liệt kê trong `devDependencies`; chạy `npm install` để cài. Nếu không cài được, mã engine vẫn chạy được (pure TS, build bằng tsc toàn cục nếu có).

### Cài đặt & chạy dev
```bash
cd D:\Git\The-Colonel-Blotto-Problem
npm install
npm run dev      # build rồi khởi động server ở cổng 3000 (hoặc PORT env)
# mở trình duyệt: http://localhost:3000
```

### Scripts
| Script | Ý nghĩa |
|--------|---------|
| `npm run build` | Biên dịch TS sang `dist/` bằng tsc |
| `npm run start` | Build rồi chạy server (`node dist/server/server.js`) |
| `npm run dev`   | Tương tự start (build + chạy) |
| `npm run test`  | Build rồi chạy `node --test dist/` |

Server log ra URL + gợi ý LAN khi khởi động.

## Cách chơi đa người chơi (cùng một máy / qua Wi-Fi)

1. Mở `http://localhost:3000` (hoặc IP máy chủ trong LAN, cổng 3000).
2. **Host:** nhập tên, chọn số người chơi (2–6), số quân mỗi người, chọn preset tường thành hoặc nhập danh sách điểm cách bằng dấu phẩy, nhấn **Tạo phòng**. Lấy mã phòng 6 ký tự.
3. Các người chơi khác mở cùng trang (tab mới / ẩn danh / máy khác trong cùng Wi-Fi), nhập mã phòng + tên, nhấn **Tham gia**.
4. Host nhấn **Bắt đầu** khi có ít nhất 2 người tham gia.
5. Mỗi lượt: nhập số quân (1–số còn lại), nhấn **Gửi**. Có thể đổi nước đi trước khi tất cả người còn quân khóa lượt.
6. Sau khi tất cả khóa, lượt được giải quyết ngay; xem banner kết quả lượt trước và bảng tầm nhìn.
7. Ván kết thúc khi hết thành hoặc hết quân — xem bảng xếp hạng và người thắng.

> Mẹo kiểm thử một người: mở 2 tab (một thường, một ẩn danh), mỗi tab tham gia với tên khác, hoặc mở trên 2 máy cùng Wi-Fi bằng IP LAN của máy host.

## API REST

| Phương thức | Đường dẫn | Tham số | Trả về |
|-------------|-----------|---------|--------|
| `GET` | `/api/health` | — | `{ ok: true }` |
| `POST` | `/api/rooms` | `{hostName, playerCount, castleValues[], soldiersPerPlayer}` | `201 { roomCode, state }` |
| `POST` | `/api/rooms/:code/join` | `{playerName}` | `{ playerId, token, state }` |
| `GET` | `/api/rooms/:code/state?playerId=&token=` | `playerId`, `token` | `{ state }` (lọc theo người xem) |
| `POST` | `/api/rooms/:code/submit` | `{playerId, token, troops}` | `{ state }` hoặc `{ error }` |
| `POST` | `/api/rooms/:code/start` | `{playerId, token}` | `{ state }` |

- `token` (crypto random) bắt buộc cho `submit`/`start`; lưu mỗi người chơi.
- `state` là `PlayerView` — lọc theo quy tắc tầm nhìn: **không bao giờ lộ số quân nước đi của người khác trong lượt hiện tại**, chỉ lộ boolean `submitted`; từ lượt 2 lộ số quân của lượt trước đó.
- Mã phòng: 4 ký tự, không dùng `0/O/1/I` tránh nhầm lẫn.
- Phòng lưu trong bộ nhớ (in-memory), mất khi khởi động lại server.

## Giả định về trường hợp biên

- **Hòa tổng điểm cuối game:** có nhiều người thắng chung cuộc (danh sách `winners`).
- **Phần dư điểm từ `floor`:** bị mất (ví dụ `a = 7`, `c = 2` → mỗi người 3 điểm, 1 điểm bị mất).
- **Hết quân sớm trước khi hết thành:** các thành còn lại không ai giành được (ai cũng hết quân, không thể đặt).
- **Người có 0 quân:** bỏ qua các lượt sau, không đặt, không trừ, không nhận điểm.
- **Đổi nước đi:** cho phép sửa số quân đã gửi cho đến khi tất cả người còn quân khóa lượt.
- **Không có tài khoản:** mỗi phiên phòng có một `token` mỗi người; localStorage lưu `roomCode/playerId/token` để chịu được refresh trang.
- **Không có bot:** cần 2+ người chơi thực (nhiều tab cùng máy đủ để kiểm thử).
- **Không lưu trữ lâu dài:** phòng mất khi server khởi động lại.

## Kiến trúc

- **Engine (`src/engine/blotto.ts`):** tách biệt hoàn toàn khỏi giao diện/mạng. Hàm thuần, cập nhật bất biến (trả về state mới), không I/O, không HTTP, dễ kiểm thử bằng `node:test`.
- **Server (`src/server/`):** `node:http` phục vụ static `public/` + JSON REST API; quản lý phòng in-memory; lọc `PlayerView` qua engine trước khi gửi client.
- **Client (`public/`):** JS thuần không build, polling trạng thái ~800ms, gửi `submit` qua REST, hiển thị pixel UI bằng CSS thuần (không yêu cầu tải bên ngoài, hoạt động ngoại tuyến trên LAN).
