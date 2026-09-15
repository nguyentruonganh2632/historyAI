# HistoryAI Studio 0.2 — trạng thái triển khai

## Sử dụng

1. Mở http://127.0.0.1:4311 và chọn **Nhập kịch bản**. Dán lời thuyết minh hoặc chọn tệp TXT/MD.
2. Chọn tiếng Việt/Anh, VieNeu/giọng Windows/tệp đọc WAV/MP3, phong cách và HD/Full HD. Có thể thêm tối đa 20 nguồn tự cung cấp bằng tiêu đề, URL và đoạn trích nguyên văn. Kịch bản được lưu; các lần sửa có bản sao trong `input/revisions/`.
3. **Kết nối AI · Vilao**: dùng kiểu compatible, địa chỉ `https://api.vilao.ai/v1`, đúng ID model DeepSeek của tài khoản, API key. Chọn **Lưu kết nối**, rồi **Kiểm tra kết nối đã lưu**. Tên model không được suy ra từ ví dụ dùng gpt-4o.
4. Bật AI trong kịch bản khi kết nối đã sẵn sàng. API key chỉ lưu trong `config/services.local` (Git bỏ qua), không trong project hoặc response API.
5. **Chuẩn bị và duyệt cảnh** chạy đến prompt. Xem các tab nguồn, đối chiếu, lời đọc, cảnh. Script Agent đưa gợi ý; không tự đổi lời đọc.
6. Sửa prompt từng cảnh nếu cần. Khi chạy tiếp, chỉ ảnh có prompt thay đổi phải tạo lại; các ảnh hoàn tất khác được giữ.
7. Flow CLI dùng adapter đã cấu hình qua `.env`. Flow manifest cho tải danh sách prompt và nhập ảnh PNG/JPG/WebP hoặc video MP4 cùng manifest ngay trong trình duyệt. Manifest phải đúng batch ID; media tên `scene-001.png` hoặc `scene-001.mp4`…
8. **Tạo ảnh và xuất video** tiếp tục đến bản xuất. Tab Video & tệp phát video, tải âm thanh, phụ đề và báo cáo. Nút tạm dừng có hiệu lực giữa các bước; không hủy một lời gọi nhà cung cấp đang thực hiện.

### Chạy và duyệt thủ công từng bước

- Cả 13 bước trên dòng thời gian đều có nút **Chạy bước này** hoặc **Chạy lại**. HistoryAI chỉ làm mới bước được chọn; các kết quả đầu vào hợp lệ ở phía trước được tái sử dụng.
- Những bước cần suy luận có thêm nút **Không AI**. Nút này tạm bỏ qua Vilao/DeepSeek trong đúng lượt chạy đó và dùng bộ xử lý cục bộ cùng các quy tắc an toàn của HistoryAI. Cấu hình AI của dự án không bị xóa.
- Trước khi gửi Flow, **Prompt Guard** khóa cứng phong cách, chủ thể, hành động, bối cảnh, chi tiết bắt buộc và điều cấm của từng cảnh. Với dự án hoạt hình, câu lệnh xung đột như người thật, live action hoặc photorealistic bị loại và hợp đồng phong cách được nhắc lại ở đầu/cuối câu lệnh.
- Không còn bắt buộc mô hình đọc ảnh để tiếp tục. Khi không có model vision, QA xác nhận Prompt Guard và kiểm tra kỹ thuật rồi đánh dấu cảnh **Cần xem lại**, thay vì tuyên bố đã nhìn thấy nội dung. Nếu muốn chắc chắn hơn, tại bước **Kiểm tra hình ảnh/video** chọn **Duyệt thủ công**, mở **Cảnh & câu lệnh**, xem từng ảnh/video và bấm **Duyệt**.
- Mỗi tài sản mới hoặc cảnh vừa tạo lại đều tự mất trạng thái duyệt cũ. Vì vậy ảnh/video mới không thể vô tình dùng lại quyết định duyệt của bản trước.
- Các bước kỹ thuật như giọng đọc, căn thời gian, Flow, phụ đề, dựng và kiểm tra bản xuất vốn dùng công cụ chuyên dụng; nút chạy riêng của chúng không phụ thuộc mô hình ngôn ngữ.

## Các agent thực sự đang chạy

- Director: bộ điều phối của HistoryAI, dùng kế hoạch JSON từ AI để cung cấp định hướng và truy vấn nghiên cứu cho worker. Lịch chạy vẫn kiểm soát bằng hợp đồng phụ thuộc và trạng thái lưu bền.
- Research: tách mệnh đề nguyên tử, tạo truy vấn theo mệnh đề, truy vấn Wikipedia/Wikisource/Crossref, lưu tầng nguồn, nhóm độc lập, revision/DOI URL và nguồn người dùng.
- Fact Check: model đối chiếu từng mệnh đề với đoạn nguồn; mã kiểm tra trích dẫn nguyên văn, tầng nguồn và tính độc lập trước khi gán Đã kiểm chứng/Có nguồn hỗ trợ/Chưa đủ nguồn/Mâu thuẫn/Bị bác bỏ.
- Script: chuẩn hóa lời đọc và tạo đề xuất biên tập để người dùng duyệt.
- TTS: VieNeu Turbo cục bộ là lựa chọn tiếng Việt chính; Windows SAPI và tệp đọc riêng vẫn được hỗ trợ.
- Timing, Visual Director, Prompting: faster-whisper căn từ/câu/pause theo audio thật; SceneManifest chia semantic beat theo lời nói, không theo mốc 6 giây. AI bổ sung quyết định cảnh và prompt nếu bật.
- Flow: browser worker, adapter CLI hoặc nhập lô có kiểm tra provenance. Worker hỗ trợ IMAGE/IMAGE_MOTION/VIDEO, x1, thời lượng video 4/6/8/10 giây và không nhận nhầm thumbnail video cho cảnh ảnh.
- QA: luôn kiểm tra cấu trúc ảnh. Nếu có model đọc ảnh, QA chấm độ sát câu đang đọc, tính hợp lý lịch sử, các chi tiết bắt buộc, watermark/chữ lạ và dùng lỗi để tạo lại có sửa prompt. Nếu không có model vision, người dùng phải bật chế độ duyệt thủ công và duyệt rõ ràng từng cảnh; HistoryAI không giả định DeepSeek văn bản đọc được ảnh.
- Subtitles, Render, Validation: phụ đề riêng, FFmpeg, kiểm tra đầu ra và giữ bản MP4 thành công trước đó.

## Phạm vi tích hợp bên ngoài cần người dùng xác nhận

- **Hermes Agent chưa được tích hợp.** Director hiện là mã HistoryAI, không phải Hermes runtime.
- Vilao cần khóa và đúng ID model từ tài khoản người dùng. Các kiểm thử tự động xác nhận hợp đồng API và xử lý lỗi, không thay cho việc đánh giá chất lượng model thực tế.
- Flow browser worker chạy Brave hiển thị bình thường, tuần tự từng cảnh, lưu media ID và dừng ở đăng nhập/2FA/CAPTCHA/hạn mức. HistoryAI không vượt bảo vệ hoặc quota của Flow. Adapter dòng lệnh chỉ hoạt động khi người dùng chủ động cấu hình một công cụ tương thích hợp lệ.
- Chưa xác nhận model đọc ảnh trên tài khoản Vilao. QA nội dung không tự bật.
- Nghiên cứu live hiện có nguồn bách khoa và trích đoạn người dùng. Chưa có nhà cung cấp tìm kiếm đa nguồn lịch sử/chuyên ngành.
- Bộ test kỹ thuật dùng media cục bộ để không tiêu tốn credit; chất lượng nghệ thuật của media Flow vẫn do người dùng duyệt trong Studio.

## Tài liệu giao thức đã đối chiếu

- API Vilao: mẫu cURL do người dùng cung cấp, POST `/v1/chat/completions`, Authorization Bearer, messages, model, max_tokens.
- Ollama dự phòng: https://docs.ollama.com/api/chat
- gflow-cli audit: https://github.com/ffroliva/gflow-cli/tree/25fffaeba85d15a5c33ecb8b3da1a9b038e47765

Giới hạn được ghi rõ để tránh nhầm “có tên agent” với “đã kiểm chứng hệ thống hoàn toàn trên dịch vụ thật”.
